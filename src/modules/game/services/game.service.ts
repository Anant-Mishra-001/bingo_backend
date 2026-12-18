import { randomBytes, randomUUID } from 'node:crypto';
import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { activeGames } from '../game.state';
import { ActiveGame } from '../interfaces/game.interface';
import { Player } from '../interfaces/player.interface';
import { Cell } from '../interfaces/board.interface';
import { generateRoomCode } from '../engine/room.engine';
import { validateBoard } from '../validators/board.validator';
import { markNumber } from '../engine/board.engine';
import { calculateCompletedLines } from '../engine/line.engine';
import { checkWinner } from '../engine/winner.engine';
import { BingoUser, BingoUserDocument } from '../schemas/user.schema';
import { Game as GameSchemaClass, GameDocument } from '../schemas/game.schema';

@Injectable()
export class GameService {
  public onGameUpdated?: (roomCode: string, game: ActiveGame) => void;
  public onGameOver?: (roomCode: string, game: ActiveGame) => void;
  private gameTimeouts = new Map<string, NodeJS.Timeout>();
  private disconnectTimeouts = new Map<string, NodeJS.Timeout>();

  constructor(
    @InjectModel(BingoUser.name) private readonly userModel: Model<BingoUserDocument>,
    @InjectModel(GameSchemaClass.name) private readonly gameModel: Model<GameDocument>,
  ) { }

  private createPlayer(username: string, socketId: string): Player {
    return {
      playerId: randomUUID(),
      resumeToken: randomBytes(32).toString('hex'),
      socketId,
      username,
      completedLines: 0,
      completedPatterns: new Set<string>(),
      isReady: false,
    };
  }

  private findSocketGame(socketId: string): ActiveGame | undefined {
    return Array.from(activeGames.values()).find(game =>
      game.players.some(player => player.socketId === socketId),
    );
  }

  async createRoom(username: string, socketId: string): Promise<ActiveGame> {
    await this.getOrCreateUser(username);
    if (this.findSocketGame(socketId)) {
      throw new BadRequestException('Leave your current room first');
    }

    let roomCode = generateRoomCode();
    while (activeGames.has(roomCode)) {
      roomCode = generateRoomCode();
    }

    const game: ActiveGame = {
      roomCode,
      status: 'WAITING',
      players: [this.createPlayer(username, socketId)],
      selectedNumbers: new Set<number>(),
    };

    activeGames.set(roomCode, game);
    return game;
  }

  async joinRoom(roomCode: string, username: string, socketId: string): Promise<ActiveGame> {
    const existingGame = activeGames.get(roomCode);
    if (!existingGame) {
      throw new NotFoundException('Room not found');
    }
    if (existingGame.players.some(player => player.socketId === socketId)) {
      return existingGame;
    }

    await this.getOrCreateUser(username);

    // Recheck membership and capacity immediately before committing the join.
    const game = activeGames.get(roomCode);
    if (game !== existingGame) {
      throw new NotFoundException('Room not found');
    }
    if (game.players.some(player => player.socketId === socketId)) {
      return game;
    }
    if (this.findSocketGame(socketId)) {
      throw new BadRequestException('Leave your current room first');
    }
    if (game.status !== 'WAITING') {
      throw new BadRequestException('Game has already started or finished');
    }
    if (game.players.length >= 2) {
      throw new BadRequestException('Room full');
    }
    if (game.players.some(player => player.username === username)) {
      throw new BadRequestException('User already joined this room');
    }

    game.players.push(this.createPlayer(username, socketId));
    return game;
  }

  async submitBoard(roomCode: string, socketId: string, rawBoard: number[][]): Promise<ActiveGame> {
    const game = activeGames.get(roomCode);
    if (!game) {
      throw new NotFoundException('Room not found');
    }

    const player = game.players.find(p => p.socketId === socketId);
    if (!player) {
      throw new NotFoundException('Player not in this room');
    }

    if (player.isReady) {
      throw new BadRequestException('Board already submitted');
    }

    if (!validateBoard(rawBoard)) {
      throw new BadRequestException('Invalid 5x5 board layout');
    }

    // Convert raw number[][] to Cell[][]
    player.board = rawBoard.map(row =>
      row.map(num => ({ value: num, marked: false })),
    );
    player.isReady = true;

    // Check if both players are ready to start the game
    if (game.players.length === 2 && game.players.every(p => p.isReady)) {
      game.status = 'PLAYING';
      // Pick random player to start
      const randomIdx = Math.floor(Math.random() * 2);
      game.currentTurnPlayerId = game.players[randomIdx].playerId;
      this.startTurnTimer(roomCode);
    }

    return game;
  }

  async selectNumber(roomCode: string, socketId: string, num: number): Promise<{ game: ActiveGame; lastMove?: any }> {
    const game = activeGames.get(roomCode);
    if (!game) {
      throw new NotFoundException('Room not found');
    }

    if (game.status !== 'PLAYING') {
      throw new BadRequestException('Game is not in PLAYING state');
    }

    if (game.disconnectExpiresAt !== undefined) {
      throw new BadRequestException('Game is paused while a player reconnects');
    }
    const player = game.players.find(p => p.socketId === socketId);
    if (!player) {
      throw new NotFoundException('Player not in this room');
    }

    // Check if we are in PHASE_RESPONSE (waiting for opponent to respond/confirm a selected number)
    if (game.pendingSelection) {
      const targetNumber = game.pendingSelection.number;
      const selectorId = game.pendingSelection.selectorPlayerId;

      if (player.playerId === selectorId) {
        throw new BadRequestException('Wait for your opponent to mark the number');
      }

      if (num !== targetNumber) {
        throw new BadRequestException(`You must mark the number called by your opponent: ${targetNumber}`);
      }

      if (!player.board) {
        throw new BadRequestException('Player board not found');
      }

      // Mark the number on the responding player's board
      let marked = false;
      for (const row of player.board) {
        const cell = row.find(c => c.value === num);
        if (cell && !cell.marked && !cell.disabled) {
          cell.marked = true;
          marked = true;
          break;
        }
      }

      if (!marked) {
        throw new BadRequestException('Number already marked or disabled');
      }

      player.completedLines = calculateCompletedLines(player.board, player.completedPatterns);

      // Clear pendingSelection
      game.pendingSelection = undefined;

      // Check for winners
      const winners: Player[] = [];
      for (const p of game.players) {
        if (p.board) {
          p.completedLines = calculateCompletedLines(p.board, p.completedPatterns);
          if (checkWinner(p.completedLines)) {
            winners.push(p);
          }
        }
      }

      const lastMove = {
        playerId: player.playerId,
        number: num,
        createdAt: new Date(),
      };

      if (winners.length > 0) {
        this.clearTurnTimer(roomCode);
        game.status = 'FINISHED';
        let winnerId = winners[0].playerId;
        if (winners.length > 1) {
          if (winners[1].completedLines > winners[0].completedLines) {
            winnerId = winners[1].playerId;
          }
        }
        game.winnerPlayerId = winnerId;
        await this.saveFinishedGame(game, lastMove);
        if (this.onGameOver) {
          this.onGameOver(roomCode, game);
        }
      } else {
        // Switch turn to the responding player (they now get to select the next number)
        game.currentTurnPlayerId = player.playerId;
        this.startTurnTimer(roomCode);
      }

      return { game, lastMove };

    } else {
      // PHASE_SELECT: Current turn player selecting a number
      if (game.currentTurnPlayerId !== player.playerId) {
        throw new BadRequestException('It is not your turn');
      }

      if (game.selectedNumbers.has(num)) {
        throw new BadRequestException('Number already selected');
      }

      if (!player.board) {
        throw new BadRequestException('Player board not found');
      }

      // Check if number is disabled
      let allowed = false;
      for (const row of player.board) {
        const cell = row.find(c => c.value === num);
        if (cell && !cell.disabled && !cell.marked) {
          cell.marked = true;
          allowed = true;
          break;
        }
      }

      if (!allowed) {
        throw new BadRequestException('Number is marked or disabled');
      }

      game.selectedNumbers.add(num);
      player.completedLines = calculateCompletedLines(player.board, player.completedPatterns);

      const lastMove = {
        playerId: player.playerId,
        number: num,
        createdAt: new Date(),
      };

      // Check if current selector player won by selecting their own number
      const winners: Player[] = [];
      if (checkWinner(player.completedLines)) {
        winners.push(player);
      }

      if (winners.length > 0) {
        this.clearTurnTimer(roomCode);
        game.status = 'FINISHED';
        game.winnerPlayerId = winners[0].playerId;
        await this.saveFinishedGame(game, lastMove);
        if (this.onGameOver) {
          this.onGameOver(roomCode, game);
        }
      } else {
        // Transition to PHASE_RESPONSE for the opponent
        game.pendingSelection = {
          number: num,
          selectorPlayerId: player.playerId,
        };
        this.startTurnTimer(roomCode);
      }

      return { game, lastMove };
    }
  }

  private startTurnTimer(roomCode: string, durationMs = 30000) {
    this.clearTurnTimer(roomCode);
    const game = activeGames.get(roomCode);
    if (!game || game.status !== 'PLAYING' || game.disconnectExpiresAt !== undefined) return;

    game.timerExpiresAt = Date.now() + durationMs;

    const timeout = setTimeout(() => {
      this.handleTimerExpired(roomCode);
    }, durationMs);

    this.gameTimeouts.set(roomCode, timeout);
    
    if (this.onGameUpdated) {
      this.onGameUpdated(roomCode, game);
    }
  }

  private clearTurnTimer(roomCode: string) {
    const timeout = this.gameTimeouts.get(roomCode);
    if (timeout) {
      clearTimeout(timeout);
      this.gameTimeouts.delete(roomCode);
    }
  }

  private async handleTimerExpired(roomCode: string) {
    const game = activeGames.get(roomCode);
    if (!game || game.status !== 'PLAYING' || game.disconnectedUsername) return;

    if (game.pendingSelection) {
      // PHASE_RESPONSE timeout: Opponent missed selecting the called number
      const opponentId = game.players.find(p => p.playerId !== game.pendingSelection!.selectorPlayerId)?.playerId;
      if (opponentId) {
        const opponent = game.players.find(p => p.playerId === opponentId);
        if (opponent && opponent.board) {
          // Disable the cell containing the pending number on opponent's board
          const num = game.pendingSelection.number;
          for (const row of opponent.board) {
            const cell = row.find(c => c.value === num);
            if (cell) {
              cell.disabled = true;
            }
          }
        }
      }

      // Clear pending selection
      game.pendingSelection = undefined;

      // Recalculate completed lines and check for winners
      const winners: Player[] = [];
      for (const p of game.players) {
        if (p.board) {
          p.completedLines = calculateCompletedLines(p.board, p.completedPatterns);
          if (checkWinner(p.completedLines)) {
            winners.push(p);
          }
        }
      }

      if (winners.length > 0) {
        game.status = 'FINISHED';
        let winnerId = winners[0].playerId;
        if (winners.length > 1) {
          if (winners[1].completedLines > winners[0].completedLines) {
            winnerId = winners[1].playerId;
          }
        }
        game.winnerPlayerId = winnerId;
        
        await this.saveFinishedGame(game, {
          playerId: opponentId || '',
          number: -1,
          createdAt: new Date(),
        });

        if (this.onGameOver) {
          this.onGameOver(roomCode, game);
        }
      } else {
        // Switch turn to the opponent (the one who missed, since they now select a new number)
        game.currentTurnPlayerId = opponentId;
        this.startTurnTimer(roomCode);
      }
    } else {
      // PHASE_SELECT timeout: Active player missed selecting a number
      const activePlayer = game.players.find(p => p.playerId === game.currentTurnPlayerId);
      if (activePlayer && activePlayer.board) {
        // Pick a random unmarked and non-disabled cell on the active player's board
        const availableCells: number[] = [];
        for (const row of activePlayer.board) {
          for (const cell of row) {
            if (!cell.marked && !cell.disabled) {
              availableCells.push(cell.value);
            }
          }
        }

        if (availableCells.length > 0) {
          const randomNum = availableCells[Math.floor(Math.random() * availableCells.length)];
          // Mark number on active player's board
          for (const row of activePlayer.board) {
            const cell = row.find(c => c.value === randomNum);
            if (cell) cell.marked = true;
          }
          activePlayer.completedLines = calculateCompletedLines(activePlayer.board, activePlayer.completedPatterns);
          
          game.selectedNumbers.add(randomNum);

          const winners: Player[] = [];
          if (checkWinner(activePlayer.completedLines)) {
            winners.push(activePlayer);
          }

          if (winners.length > 0) {
            game.status = 'FINISHED';
            game.winnerPlayerId = winners[0].playerId;
            await this.saveFinishedGame(game, {
              playerId: activePlayer.playerId,
              number: randomNum,
              createdAt: new Date(),
            });

            if (this.onGameOver) {
              this.onGameOver(roomCode, game);
            }
          } else {
            // Transition to PHASE_RESPONSE for the opponent
            game.pendingSelection = {
              number: randomNum,
              selectorPlayerId: activePlayer.playerId,
            };
            this.startTurnTimer(roomCode);
          }
        } else {
          // No available numbers (highly unlikely)
          // Just switch turn
          game.currentTurnPlayerId = game.players.find(p => p.playerId !== game.currentTurnPlayerId)?.playerId;
          this.startTurnTimer(roomCode);
        }
      }
    }
  }

  getGame(roomCode: string): ActiveGame | undefined {
    return activeGames.get(roomCode);
  }

  cleanGame(roomCode: string): void {
    this.clearTurnTimer(roomCode);
    for (const player of activeGames.get(roomCode)?.players ?? []) {
      this.clearDisconnectTimer(player);
    }
    activeGames.delete(roomCode);
  }

  leaveRoom(roomCode: string, socketId: string): void {
    const game = activeGames.get(roomCode);
    if (!game) return;

    const departing = game.players.find(p => p.socketId === socketId);
    if (!departing) return;
    this.clearDisconnectTimer(departing);
    game.players = game.players.filter(p => p !== departing);
    this.updateDisconnectState(game);

    if (game.players.length === 0) {
      this.cleanGame(roomCode);
      return;
    }

    if (game.status === 'PLAYING') {
      const remainingPlayer = game.players[0];
      game.status = 'FINISHED';
      game.winnerPlayerId = remainingPlayer.playerId;
      this.clearTurnTimer(roomCode);
    } else if (game.status === 'FINISHED') {
      this.cleanGame(roomCode);
    }
  }

  async requestPlayAgain(roomCode: string, socketId: string): Promise<ActiveGame> {
    const game = activeGames.get(roomCode);
    if (!game) {
      throw new NotFoundException('Room not found');
    }

    if (game.status !== 'FINISHED') {
      throw new BadRequestException('Game is not finished yet');
    }

    const player = game.players.find(p => p.socketId === socketId);
    if (!player) {
      throw new NotFoundException('Player not in this room');
    }

    if (!game.playAgainRequests) {
      game.playAgainRequests = [];
    }

    if (!game.playAgainRequests.includes(player.playerId)) {
      game.playAgainRequests.push(player.playerId);
    }

    if (game.playAgainRequests.length === 2) {
      game.status = 'WAITING';
      game.selectedNumbers = new Set<number>();
      game.winnerPlayerId = undefined;
      game.timerExpiresAt = undefined;
      game.pendingSelection = undefined;
      game.playAgainRequests = [];

      for (const p of game.players) {
        p.board = undefined;
        p.isReady = false;
        p.completedLines = 0;
        p.completedPatterns = new Set<string>();
      }
    }

    return game;
  }

  reconnectRoom(roomCode: string, resumeToken: string, socketId: string) {
    const game = activeGames.get(roomCode);
    const player = game?.players.find(p => p.resumeToken === resumeToken);
    if (!game || !player) {
      throw new NotFoundException('Saved game session expired');
    }
    if (this.findSocketGame(socketId) && player.socketId !== socketId) {
      throw new BadRequestException('Leave your current room first');
    }

    const previousSocketId = player.socketId;
    this.clearDisconnectTimer(player);
    player.socketId = socketId;
    this.updateDisconnectState(game);

    if (game.status === 'PLAYING' && game.disconnectExpiresAt === undefined && !game.timerExpiresAt) {
      this.startTurnTimer(roomCode, game.pausedTurnRemainingMs);
      game.pausedTurnRemainingMs = undefined;
    }

    return { game, previousSocketId };
  }

  private clearDisconnectTimer(player: Player) {
    clearTimeout(this.disconnectTimeouts.get(player.playerId));
    this.disconnectTimeouts.delete(player.playerId);
    player.disconnectExpiresAt = undefined;
  }

  private updateDisconnectState(game: ActiveGame) {
    const disconnected = game.players
      .filter(player => player.disconnectExpiresAt !== undefined)
      .sort((a, b) => a.disconnectExpiresAt! - b.disconnectExpiresAt!)[0];
    game.disconnectedUsername = disconnected?.username;
    game.disconnectExpiresAt = disconnected?.disconnectExpiresAt;
  }

  async handlePlayerDisconnect(socketId: string): Promise<string | undefined> {
    const game = this.findSocketGame(socketId);
    const player = game?.players.find(p => p.socketId === socketId);
    if (!game || !player) return;

    player.socketId = undefined;
    if (game.status === 'PLAYING' && game.timerExpiresAt) {
      game.pausedTurnRemainingMs = Math.max(0, game.timerExpiresAt - Date.now());
      this.clearTurnTimer(game.roomCode);
      game.timerExpiresAt = undefined;
    }

    player.disconnectExpiresAt = Date.now() + 30000;
    this.updateDisconnectState(game);

    const timeout = setTimeout(async () => {
      this.clearDisconnectTimer(player);
      if (activeGames.get(game.roomCode) !== game || player.socketId) return;

      if (game.status === 'WAITING') {
        game.players = game.players.filter(p => p !== player);
        this.updateDisconnectState(game);
        if (game.players.length === 0) this.cleanGame(game.roomCode);
        else this.onGameUpdated?.(game.roomCode, game);
        return;
      }

      const remainingPlayer = game.players.find(p => p !== player && p.socketId);
      if (game.status === 'FINISHED' || !remainingPlayer) {
        this.cleanGame(game.roomCode);
        return;
      }

      game.status = 'FINISHED';
      game.winnerPlayerId = remainingPlayer.playerId;
      this.updateDisconnectState(game);
      await this.saveFinishedGame(game, {
        playerId: remainingPlayer.playerId,
        number: -1,
        createdAt: new Date(),
      });
      this.onGameOver?.(game.roomCode, game);
    }, 30000);

    this.disconnectTimeouts.set(player.playerId, timeout);
    return game.roomCode;
  }

  private async getOrCreateUser(username: string): Promise<BingoUserDocument> {
    return this.userModel.findOneAndUpdate(
      { username },
      { $setOnInsert: { username } },
      { upsert: true, returnDocument: 'after' },
    ).exec();
  }

  private async saveFinishedGame(game: ActiveGame, lastMove: any): Promise<void> {
    try {
      // 1. Update stats for all players
      for (const p of game.players) {
        const isWinner = p.playerId === game.winnerPlayerId;
        await this.userModel.updateOne(
          { username: p.username },
          {
            $inc: {
              gamesPlayed: 1,
              wins: isWinner ? 1 : 0,
            },
          },
        ).exec();
      }

      // 2. Prepare players data for schema mapping
      const playersForDb = game.players.map(p => ({
        playerId: p.playerId,
        username: p.username,
        completedLines: p.completedLines,
        completedPatterns: Array.from(p.completedPatterns),
        board: p.board || [],
      }));

      // 3. Map moves (we can record selectNumbers as moves log)
      const movesForDb = Array.from(game.selectedNumbers).map((num, idx) => ({
        playerId: idx % 2 === 0 ? game.players[0].playerId : game.players[1].playerId, // Approximate player turn mapping
        number: num,
        createdAt: new Date(),
      }));

      // Update the last move to match the actual caller
      if (movesForDb.length > 0) {
        movesForDb[movesForDb.length - 1] = lastMove;
      }

      // 4. Save game history to database
      const gameHistory = new this.gameModel({
        roomCode: game.roomCode,
        status: 'FINISHED',
        currentTurnPlayerId: game.currentTurnPlayerId || '',
        winnerPlayerId: game.winnerPlayerId || '',
        selectedNumbers: Array.from(game.selectedNumbers),
        players: playersForDb,
        moves: movesForDb,
        startedAt: new Date(),
        endedAt: new Date(),
      });

      await gameHistory.save();
    } catch (err) {
      console.error('Error saving finished game status to DB:', err);
    }
  }
}
