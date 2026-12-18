import {
  WebSocketGateway,
  SubscribeMessage,
  WebSocketServer,
  ConnectedSocket,
  MessageBody,
  OnGatewayDisconnect,
} from "@nestjs/websockets";
import { Server, Socket } from "socket.io";
import { GameService } from "../services/game.service";
import { CreateRoomDto } from "../dto/create-room.dto";
import { JoinRoomDto } from "../dto/join-room.dto";
import { SubmitBoardDto } from "../dto/submit-board.dto";
import { SelectNumberDto } from "../dto/select-number.dto";
import { SocketEvents } from "../constants/socket-events.constant";
import { ActiveGame } from "../interfaces/game.interface";
import { UsePipes, ValidationPipe, Logger } from "@nestjs/common";

@WebSocketGateway({
  cors: {
    origin: "*",
  },
})
export class GameGateway implements OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(GameGateway.name);


  constructor(private readonly gameService: GameService) {
    this.gameService.onGameUpdated = (_roomCode: string, game: ActiveGame) => {
      this.emitGameState(game);
    };
    this.gameService.onGameOver = (_roomCode: string, game: ActiveGame) => {
      this.emitGameState(game, SocketEvents.GAME_OVER);
    };
  }

  async handleDisconnect(client: Socket) {
    this.logger.log(`Socket disconnected: ${client.id}`);
    const roomCode = await this.gameService.handlePlayerDisconnect(client.id);
    if (roomCode) {
      const game = this.gameService.getGame(roomCode);
      if (game) {
        this.emitGameState(game);
      }
    }
  }



  @UsePipes(new ValidationPipe({ transform: true }))
  @SubscribeMessage(SocketEvents.CREATE_ROOM)
  async handleCreateRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: CreateRoomDto,
  ) {
    try {
      const game = await this.gameService.createRoom(payload.username, client.id);
      if (!await this.attachClient(client, game)) return;
      client.emit(SocketEvents.ROOM_CREATED, { roomCode: game.roomCode });
      this.emitGameState(game);
    } catch (err: any) {
      client.emit(SocketEvents.ERROR, { message: err.message || 'Error creating room' });
    }
  }

  @UsePipes(new ValidationPipe({ transform: true }))
  @SubscribeMessage(SocketEvents.JOIN_ROOM)
  async handleJoinRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: JoinRoomDto,
  ) {
    try {
      const game = await this.gameService.joinRoom(payload.roomCode, payload.username, client.id);
      if (!await this.attachClient(client, game)) return;

      const player = game.players.find(p => p.socketId === client.id);
      this.server.to(game.roomCode).emit(SocketEvents.PLAYER_JOINED, {
        username: player?.username,
        playerId: player?.playerId,
      });
      this.emitGameState(game);
    } catch (err: any) {
      client.emit(SocketEvents.ERROR, { message: err.message || 'Error joining room' });
    }
  }

  @SubscribeMessage(SocketEvents.RECONNECT_GAME)
  async handleReconnectGame(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { roomCode: string; resumeToken: string },
  ) {
    try {
      if (typeof payload?.roomCode !== 'string' || typeof payload.resumeToken !== 'string') {
        throw new Error('Invalid game session');
      }
      const { game, previousSocketId } = this.gameService.reconnectRoom(
        payload.roomCode, payload.resumeToken, client.id,
      );
      if (previousSocketId && previousSocketId !== client.id) {
        const previousSocket = this.server.sockets.sockets.get(previousSocketId);
        await previousSocket?.leave(game.roomCode);
        previousSocket?.emit(SocketEvents.ROOM_SESSION_ENDED, { message: 'This game resumed in another connection.' });
      }
      if (!await this.attachClient(client, game)) return;
      this.emitGameState(game);
    } catch (err: any) {
      client.emit(SocketEvents.ROOM_SESSION_ENDED, { message: err.message || 'Error reconnecting to room' });
    }
  }

  private async attachClient(client: Socket, game: ActiveGame): Promise<boolean> {
    if (client.connected) await client.join(game.roomCode);
    if (!client.connected) {
      await this.handleDisconnect(client);
      return false;
    }

    const player = game.players.find(p => p.socketId === client.id);
    if (!player) return false;
    client.emit(SocketEvents.ROOM_SESSION, {
      roomCode: game.roomCode,
      playerId: player.playerId,
      resumeToken: player.resumeToken,
    });
    return true;
  }

  @SubscribeMessage(SocketEvents.SEND_CHAT)
  async handleSendChat(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { roomCode: string; message: string },
  ) {
    try {
      const game = this.gameService.getGame(payload.roomCode);
      if (!game) return;

      const player = game.players.find(p => p.socketId === client.id);
      if (!player) return;

      this.server.to(payload.roomCode).emit(SocketEvents.CHAT_RECEIVED, {
        username: player.username,
        message: payload.message,
        createdAt: new Date(),
        isEmoji: /^\p{Emoji}$/u.test(payload.message.trim()),
      });
    } catch (err: any) {
      client.emit(SocketEvents.ERROR, { message: err.message || 'Error sending chat' });
    }
  }

  @UsePipes(new ValidationPipe({ transform: true }))
  @SubscribeMessage(SocketEvents.SUBMIT_BOARD)
  async handleSubmitBoard(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: SubmitBoardDto,
  ) {
    try {
      const game = await this.gameService.submitBoard(payload.roomCode, client.id, payload.board);

      this.emitGameState(game);

      if (game.status === 'PLAYING') {
        this.server.to(game.roomCode).emit(SocketEvents.GAME_STARTED, {
          currentTurnPlayerId: game.currentTurnPlayerId,
        });
      }
    } catch (err: any) {
      client.emit(SocketEvents.ERROR, { message: err.message || 'Error submitting board' });
    }
  }

  @UsePipes(new ValidationPipe({ transform: true }))
  @SubscribeMessage(SocketEvents.SELECT_NUMBER)
  async handleSelectNumber(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: SelectNumberDto,
  ) {
    try {
      const { game } = await this.gameService.selectNumber(
        payload.roomCode,
        client.id,
        payload.number,
      );

      this.server.to(game.roomCode).emit(SocketEvents.NUMBER_SELECTED, {
        playerId: game.players.find(p => p.socketId === client.id)?.playerId,
        number: payload.number,
      });

      this.emitGameState(game);

      if (game.status === 'FINISHED') {
        this.emitGameState(game, SocketEvents.GAME_OVER);
      } else {
        this.server.to(game.roomCode).emit(SocketEvents.TURN_CHANGED, {
          currentTurnPlayerId: game.currentTurnPlayerId,
        });
      }
    } catch (err: any) {
      client.emit(SocketEvents.ERROR, { message: err.message || 'Error selecting number' });
    }
  }

  @SubscribeMessage(SocketEvents.REQUEST_PLAY_AGAIN)
  async handleRequestPlayAgain(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { roomCode: string },
  ) {
    try {
      const game = await this.gameService.requestPlayAgain(payload.roomCode, client.id);
      this.emitGameState(game);
    } catch (err: any) {
      client.emit(SocketEvents.ERROR, { message: err.message || 'Error requesting play again' });
    }
  }

  @SubscribeMessage(SocketEvents.LEAVE_ROOM)
  async handleLeaveRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { roomCode: string },
  ) {
    try {
      this.gameService.leaveRoom(payload.roomCode, client.id);
      client.leave(payload.roomCode);

      const game = this.gameService.getGame(payload.roomCode);
      if (game) {
        this.emitGameState(game);
      }
    } catch (err: any) {
      client.emit(SocketEvents.ERROR, { message: err.message || 'Error leaving room' });
    }
  }

  @SubscribeMessage('SYNC_CLOCK')
  handleSyncClock(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { clientTime: number },
  ) {
    client.emit('SYNC_CLOCK_RESPONSE', {
      clientTime: payload.clientTime,
      serverTime: Date.now(),
    });
  }

  private emitGameState(
    game: ActiveGame,
    event: typeof SocketEvents.GAME_UPDATED | typeof SocketEvents.GAME_OVER = SocketEvents.GAME_UPDATED,
  ) {
    for (const player of game.players) {
      if (!player.socketId) continue;
      const snapshot = this.serializeGame(game, player.playerId);
      const payload = event === SocketEvents.GAME_OVER
        ? { winnerPlayerId: game.winnerPlayerId, game: snapshot }
        : snapshot;
      this.server.sockets.sockets.get(player.socketId)?.emit(event, payload);
    }
  }

  private serializeGame(game: ActiveGame, viewerId: string) {
    return {
      roomCode: game.roomCode,
      status: game.status,
      currentTurnPlayerId: game.currentTurnPlayerId,
      winnerPlayerId: game.winnerPlayerId,
      selectedNumbers: Array.from(game.selectedNumbers),
      timerExpiresAt: game.timerExpiresAt,
      timerDurationRemaining: game.timerExpiresAt ? Math.max(0, Math.ceil((game.timerExpiresAt - Date.now()) / 1000)) : undefined,
      pendingSelection: game.pendingSelection,
      disconnectedUsername: game.disconnectedUsername,
      disconnectExpiresAt: game.disconnectExpiresAt,
      disconnectDurationRemaining: game.disconnectExpiresAt ? Math.max(0, Math.ceil((game.disconnectExpiresAt - Date.now()) / 1000)) : undefined,
      playAgainRequests: game.playAgainRequests || [],
      players: game.players.map(p => ({
        playerId: p.playerId,
        username: p.username,
        completedLines: p.completedLines,
        isReady: p.isReady,
        ...(p.playerId === viewerId || game.status === 'FINISHED'
          ? { board: p.board, completedPatterns: Array.from(p.completedPatterns) }
          : {}),
      })),
    };
  }
}
