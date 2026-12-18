import type { Server, Socket } from 'socket.io';
import { SocketEvents } from '../constants/socket-events.constant';
import { activeGames } from '../game.state';
import { GameService } from '../services/game.service';
import { GameGateway } from './game.gateway';

const board = Array.from({ length: 5 }, (_, row) =>
  Array.from({ length: 5 }, (_, column) => row * 5 + column + 1),
);
const reversedBoard = board.map(row => [...row].reverse());

describe('Multiplayer room gateway', () => {
  let service: GameService;
  let gateway: GameGateway;
  let sockets: Map<string, Socket>;
  let findUser: jest.Mock;

  function socket(id: string) {
    const events: { event: string; payload: any }[] = [];
    const client = {
      id,
      connected: true,
      join: jest.fn(),
      leave: jest.fn(),
      emit: (event: string, payload: unknown) => {
        events.push({ event, payload: JSON.parse(JSON.stringify(payload)) });
      },
    };
    const serverSocket = client as unknown as Socket;
    sockets.set(id, serverSocket);
    return {
      client: serverSocket,
      events,
      last: (event: string) => events.filter(entry => entry.event === event).at(-1)?.payload,
      disconnect: async () => {
        client.connected = false;
        sockets.delete(id);
        await gateway.handleDisconnect(serverSocket);
      },
    };
  }

  async function createMatch() {
    const host = socket('host');
    const guest = socket('guest');
    await gateway.handleCreateRoom(host.client, { username: 'Host' });
    const hostSession = host.last(SocketEvents.ROOM_SESSION);
    const { roomCode } = hostSession;
    await gateway.handleJoinRoom(guest.client, { roomCode, username: 'Guest' });
    return { host, guest, hostSession, roomCode };
  }

  beforeEach(() => {
    jest.useFakeTimers();
    findUser = jest.fn().mockImplementation(() => ({ exec: async () => ({}) }));
    const userModel = { findOneAndUpdate: findUser, updateOne: () => ({ exec: async () => {} }) };
    const gameModel = class { async save() {} };
    service = new GameService(userModel as never, gameModel as never);
    gateway = new GameGateway(service);
    sockets = new Map();
    gateway.server = {
      sockets: { sockets },
      to: () => ({ emit: jest.fn() }),
    } as unknown as Server;
  });

  afterEach(() => {
    for (const roomCode of activeGames.keys()) service.cleanGame(roomCode);
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('resumes a pending move with the same identity, board, and remaining time', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const { host, guest, hostSession, roomCode } = await createMatch();
    await gateway.handleSubmitBoard(host.client, { roomCode, board });
    await gateway.handleSubmitBoard(guest.client, { roomCode, board: reversedBoard });
    await gateway.handleSelectNumber(host.client, { roomCode, number: 1 });
    await jest.advanceTimersByTimeAsync(7000);
    await host.disconnect();
    await guest.disconnect();

    const restoredHost = socket('host-new');
    await gateway.handleReconnectGame(restoredHost.client, {
      roomCode, resumeToken: hostSession.resumeToken,
    });
    expect(restoredHost.last(SocketEvents.ROOM_SESSION)).toEqual(hostSession);
    expect(restoredHost.last(SocketEvents.GAME_UPDATED)).toMatchObject({
      currentTurnPlayerId: hostSession.playerId,
      pendingSelection: { number: 1, selectorPlayerId: hostSession.playerId },
      disconnectedUsername: 'Guest',
      players: [{ board: expect.any(Array) }, expect.objectContaining({ username: 'Guest' })],
    });
    expect(restoredHost.last(SocketEvents.GAME_UPDATED).timerExpiresAt).toBeUndefined();

    const restoredGuest = socket('guest-new');
    const guestSession = guest.last(SocketEvents.ROOM_SESSION);
    await gateway.handleReconnectGame(restoredGuest.client, {
      roomCode, resumeToken: guestSession.resumeToken,
    });
    const state = restoredGuest.last(SocketEvents.GAME_UPDATED);
    expect(state.timerExpiresAt - Date.now()).toBe(23000);
    expect(state.disconnectedUsername).toBeUndefined();
    expect(restoredHost.last(SocketEvents.GAME_UPDATED).players[0].board[0][0].marked).toBe(true);

    await gateway.handleSelectNumber(restoredGuest.client, { roomCode, number: 1 });
    expect(restoredGuest.last(SocketEvents.GAME_UPDATED)).toMatchObject({
      currentTurnPlayerId: guestSession.playerId,
    });
    expect(restoredGuest.last(SocketEvents.GAME_UPDATED).pendingSelection).toBeUndefined();
  });

  it('rejects a bad resume token without changing the player connection', async () => {
    const { host, roomCode } = await createMatch();
    const other = socket('other');
    await gateway.handleReconnectGame(other.client, { roomCode, resumeToken: 'Host' });
    expect(other.last(SocketEvents.ROOM_SESSION_ENDED)).toEqual({
      message: 'Saved game session expired',
    });
    expect(other.last(SocketEvents.GAME_UPDATED)).toBeUndefined();
    expect(service.getGame(roomCode)?.players[0].socketId).toBe(host.client.id);
  });

  it('sends only the viewer board in setup and play, then reveals both at game over', async () => {
    const { host, guest, roomCode, hostSession } = await createMatch();
    await gateway.handleSubmitBoard(host.client, { roomCode, board });
    expect(guest.last(SocketEvents.GAME_UPDATED).players[0]).toMatchObject({ isReady: true });
    expect(guest.last(SocketEvents.GAME_UPDATED).players[0]).not.toHaveProperty('board');
    await gateway.handleSubmitBoard(guest.client, { roomCode, board: reversedBoard });

    for (const [viewer, own, opponent, firstValue] of [
      [host, 0, 1, 1],
      [guest, 1, 0, 5],
    ] as const) {
      const state = viewer.last(SocketEvents.GAME_UPDATED);
      expect(state.status).toBe('PLAYING');
      expect(state.players[own].board[0][0].value).toBe(firstValue);
      expect(state.players[opponent]).toMatchObject({ isReady: true, completedLines: 0 });
      expect(state.players[opponent]).not.toHaveProperty('board');
      expect(state.players[opponent]).not.toHaveProperty('completedPatterns');
      expect(JSON.stringify(state)).not.toContain(hostSession.resumeToken);
    }

    await guest.disconnect();
    await jest.advanceTimersByTimeAsync(30_000);
    const result = host.last(SocketEvents.GAME_OVER);
    expect(result.winnerPlayerId).toBe(hostSession.playerId);
    expect(result.game.players.map(player => player.board[0][0].value)).toEqual([1, 5]);
  });

  it('admits just one simultaneous join and allows the winning socket to retry', async () => {
    const host = socket('host');
    const first = socket('first');
    const second = socket('second');
    await gateway.handleCreateRoom(host.client, { username: 'Host' });
    const { roomCode } = host.last(SocketEvents.ROOM_SESSION);

    let finishLookup!: () => void;
    const lookup = new Promise<void>(resolve => { finishLookup = resolve; });
    findUser.mockReturnValue({ exec: () => lookup });
    const joins = [
      gateway.handleJoinRoom(first.client, { roomCode, username: 'First' }),
      gateway.handleJoinRoom(second.client, { roomCode, username: 'Second' }),
    ];
    expect(findUser).toHaveBeenCalledTimes(3);
    finishLookup();
    await Promise.all(joins);

    expect(service.getGame(roomCode)?.players).toHaveLength(2);
    expect(first.last(SocketEvents.ROOM_SESSION)).toBeDefined();
    expect(second.last(SocketEvents.ERROR)).toEqual({ message: 'Room full' });
    expect(second.client.join).not.toHaveBeenCalled();

    const originalSession = first.last(SocketEvents.ROOM_SESSION);
    await gateway.handleJoinRoom(first.client, { roomCode, username: 'First' });
    expect(first.last(SocketEvents.ROOM_SESSION)).toEqual(originalSession);
    expect(service.getGame(roomCode)?.players).toHaveLength(2);
  });
});
