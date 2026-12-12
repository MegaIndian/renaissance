import type { RemoteChange } from '@renaissance/core/remote-audio';

import { FakeSession } from '@/test/fake-cast';

import { createCastControl } from './control';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup() {
  const session = new FakeSession();
  const control = createCastControl(session);
  const changes: RemoteChange[] = [];
  control.on((change) => changes.push(change));
  return { session, client: session.client, control, changes };
}

describe('the Cast SDK as a remote control', () => {
  it('loads a song on the Default Media Receiver with its type, start, length and metadata', async () => {
    const { client, control } = setup();
    await control.load({
      url: 'http://jf:8096/Audio/1/universal?ApiKey=k',
      contentType: 'audio/flac',
      position: 42,
      duration: 200,
      autoplay: true,
      metadata: { title: 'Song', artist: 'Band', album: 'LP', images: ['http://jf/art.jpg'] },
    });
    expect(client.loads).toEqual([
      {
        autoplay: true,
        startTime: 42,
        mediaInfo: {
          contentUrl: 'http://jf:8096/Audio/1/universal?ApiKey=k',
          contentType: 'audio/flac',
          streamType: 'buffered',
          streamDuration: 200,
          metadata: {
            type: 'musicTrack',
            title: 'Song',
            artist: 'Band',
            albumTitle: 'LP',
            images: [{ url: 'http://jf/art.jpg' }],
          },
        },
      },
    ]);
  });

  it('a refused load rejects, so the player shows the song could not be played', async () => {
    const { client, control } = setup();
    client.refuse = true;
    await expect(
      control.load({
        url: 'u',
        contentType: 'audio/mpeg',
        position: 0,
        duration: null,
        autoplay: true,
        metadata: null,
      }),
    ).rejects.toThrow('LOAD_FAILED');
  });

  it('turns status updates into one state change each, with the idle reason', () => {
    const { client, changes } = setup();
    client.state('loading');
    client.state('playing', null, 180);
    client.state('playing');
    client.state('paused');
    client.state('idle', 'finished');
    client.state('idle', 'interrupted');
    client.state('weird');
    expect(changes).toEqual([
      { type: 'state', state: 'buffering', idleReason: null },
      { type: 'duration', duration: 180 },
      { type: 'state', state: 'playing', idleReason: null },
      { type: 'state', state: 'paused', idleReason: null },
      { type: 'state', state: 'idle', idleReason: 'finished' },
      { type: 'state', state: 'idle', idleReason: 'interrupted' },
    ]);
  });

  it('reports progress, and a new load tells the same state again', async () => {
    const { client, control, changes } = setup();
    client.progress.fire(5, 120);
    client.progress.fire(6, 120);
    client.state('playing');
    await control.load({
      url: 'u2',
      contentType: 'audio/mpeg',
      position: 0,
      duration: 90,
      autoplay: true,
      metadata: null,
    });
    client.state('playing');
    expect(changes).toEqual([
      { type: 'duration', duration: 120 },
      { type: 'time', position: 5 },
      { type: 'time', position: 6 },
      { type: 'state', state: 'playing', idleReason: null },
      { type: 'state', state: 'playing', idleReason: null },
    ]);
    expect(client.loads[0]?.mediaInfo).not.toHaveProperty('metadata');
  });

  it('plays, pauses and seeks the receiver; volume is the TV’s and follows its remote', async () => {
    const { session, client, control } = setup();
    const volumes: number[] = [];
    control.onVolume((v) => volumes.push(v));
    await flush();
    expect(volumes).toEqual([0.4]);
    control.play();
    control.pause();
    control.seek(33);
    expect(client.log).toEqual(['play', 'pause', 'seek 33']);
    control.setVolume(0.7);
    control.setVolume(0.7);
    expect(session.volumes).toEqual([0.7]);
    // The TV's own remote: read on every third progress tick.
    session.volume = 0.2;
    client.progress.fire(1, 100);
    client.progress.fire(2, 100);
    client.progress.fire(3, 100);
    await flush();
    expect(volumes).toEqual([0.4, 0.2]);
  });

  it('a native call that fails is reported, not thrown', async () => {
    const session = new FakeSession();
    const errors: unknown[] = [];
    session.client.play = () => Promise.reject(new Error('no media'));
    session.client.seek = () => {
      throw new Error('sync');
    };
    const control = createCastControl(session, (e) => errors.push(e));
    control.play();
    control.seek(1);
    await flush();
    expect(errors.map((e) => (e as Error).message)).toEqual(['sync', 'no media']);
  });

  it('stops listening when disposed', () => {
    const { client, control, changes } = setup();
    expect(client.listening).toBe(2);
    control.dispose();
    expect(client.listening).toBe(0);
    client.state('playing');
    expect(changes).toEqual([]);
  });
});
