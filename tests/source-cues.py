"""Run against the installed Liquidsoap and FFmpeg with a private loopback Icecast sink."""
import array
import base64
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from uuid import uuid4
from urllib.request import Request, urlopen


class SourceCues(unittest.TestCase):
    def test_track_changes_land_on_the_encoded_stereo_samples(self):
        station = Path(__file__).resolve().parents[1] / 'deploy/station.liq'
        with tempfile.TemporaryDirectory() as root, socket.socket() as sink, socket.socket() as harbor:
            root = Path(root)
            for name in ['music', 'playlists', 'state', 'credentials']:
                (root / name).mkdir()
            for name in ['icecast-source', 'microphone', 'studio']:
                (root / 'credentials' / name).write_text('test')
            # Both files deliberately finish in the middle of a Liquidsoap frame.
            for title, level, samples in [('Alpha', '0.21', 48533), ('Beta', '0.41', 103799)]:
                subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', f'aevalsrc={level}:s=44100',
                                '-af', f'atrim=end_sample={samples}', '-metadata', 'title=' + title,
                                '-metadata', 'artist=Fixture', '-c:a', 'flac', str(root / 'music' / (title + '.flac'))], check=True)
            active_file = root / 'playlists/active.json'
            original = dict(id=str(uuid4()), revision=str(uuid4()), repeat=True,
                            tracks=[str(root / 'music' / (name + '.flac')) for name in ['Alpha', 'Beta']])
            active_file.write_text(json.dumps(original))
            sink.bind(('127.0.0.1', 0))
            sink.listen(1)
            sink.settimeout(35)
            harbor.bind(('127.0.0.1', 0))
            harbor_port = harbor.getsockname()[1]
            harbor.close()
            control = root / 'control.sock'
            config = station.read_text().replace('/var/lib/l8nite-tx', str(root)).replace('/run/l8nite-tx/control.sock', str(control))
            config = config.replace('port=8018', f'port={sink.getsockname()[1]}').replace('port=8005', f'port={harbor_port}')
            # Advance the disposable transmitter clock only after it changes selection.
            expire_marker = root / 'expire-after-selection'
            config = config.replace('at = time()\n      at >= ticket.deadline',
                f'at = if file.exists("{expire_marker}") and selection().revision == ticket.revision then ticket.deadline else time() end\n      at >= ticket.deadline')
            config += '\nserver.register(namespace="fixture", "library", fun (_) -> json.stringify(known_entries()))\n'
            (root / 'station.liq').write_text(config)
            ogg = bytearray()

            def capture():
                client, _ = sink.accept()
                with client, client.makefile('rb') as data:
                    self.assertTrue(data.readline().startswith(b'SOURCE /studio.ogg '))
                    while data.readline().strip():
                        pass
                    client.sendall(b'HTTP/1.0 200 OK\r\n\r\n')
                    while chunk := data.read(4096):
                        ogg.extend(chunk)

            def command(name):
                with socket.socket(socket.AF_UNIX) as client:
                    client.settimeout(2)
                    client.connect(str(control))
                    client.sendall(name.encode() + b'\n')
                    result = bytearray()
                    while b'\nEND' not in result:
                        part = client.recv(8192)
                        if not part:
                            raise ConnectionError('control socket closed')
                        result.extend(part)
                    return result.split(b'\nEND')[0].strip()

            capture_thread = threading.Thread(target=capture, daemon=True)
            capture_thread.start()
            args = [os.environ.get('LIQUIDSOAP', 'liquidsoap')]
            if os.getenv('LIQUIDSOAP_STDLIB'):
                args.extend(['--stdlib', os.environ['LIQUIDSOAP_STDLIB']])
            env = {**os.environ, 'CREDENTIALS_DIRECTORY': str(root / 'credentials'), 'XDG_CACHE_HOME': str(root / 'cache')}
            with (root / 'source.log').open('wb') as log:
                process = subprocess.Popen([*args, str(root / 'station.liq')], stdout=log, stderr=log, env=env)
                def snapshot(predicate, timeout):
                    deadline = time.monotonic() + timeout
                    while time.monotonic() < deadline:
                        if process.poll() is not None:
                            self.fail((root / 'source.log').read_text()[-2500:])
                        if control.exists():
                            state = json.loads(command('tx.cues'))
                            if state and predicate(state['cues']):
                                return state
                        time.sleep(.1)
                    self.fail('Timed out waiting for the source cue: ' + (root / 'source.log').read_text()[-1500:])

                try:
                    state = snapshot(lambda rows: len({r['sample'] for r in rows}) >= 5, 50)
                    with subprocess.Popen(['ffmpeg', '-v', 'error', '-nostdin', '-re', '-f', 'lavfi', '-i',
                            'sine=r=44100', '-c:a', 'libmp3lame', '-content_type', 'audio/mpeg',
                            '-f', 'mp3', f'icecast://source:test@127.0.0.1:{harbor_port}/studio'],
                            stdin=subprocess.DEVNULL, stderr=log) as dj:
                        try:
                            snapshot(lambda rows: rows and rows[0]['path'] is None and rows[0]['title'] is None, 12)
                            def set_title(title):
                                uri = f'http://127.0.0.1:{harbor_port}/admin/metadata?mount=/studio&mode=updinfo&song={title}'
                                auth = base64.b64encode(b'source:test').decode()
                                with urlopen(Request(uri, headers={'Authorization': 'Basic ' + auth}), timeout=2) as reply:
                                    self.assertEqual(reply.status, 200)
                                return snapshot(lambda rows: rows and rows[0]['title'] == title, 10)
                            one = set_title('DJ-One')['cues'][0]
                            time.sleep(.3)
                            two = set_title('DJ-Two')['cues']
                            self.assertGreater(two[0]['sample'], one['sample'])
                            self.assertTrue(any(r['sample'] == one['sample'] and r['title'] == 'DJ-One' for r in two))
                            history = json.loads(command('tx.cues history'))[-1]
                            self.assertEqual(history['session'], state['session'])
                            self.assertEqual(history['zero'], state['zero'])
                            self.assertEqual(history['cues'][0]['sample'], two[0]['sample'])
                            self.assertIsNone(history['closedAt'])
                        finally:
                            dj.terminate()
                    self.assertEqual(command('tx.stop'), b'ok')
                    deadline = time.monotonic() + 6
                    while time.monotonic() < deadline:
                        closed = json.loads(command('tx.cues history'))[-1]
                        if closed['closedAt'] is not None:
                            break
                        time.sleep(.1)
                    self.assertGreater(closed['closedAt'], history['session'])
                    self.assertEqual(closed['session'], history['session'])
                    self.assertTrue(any(row['title'] == 'DJ-Two' for row in closed['cues']))

                    def studio_state():
                        # Read the same control responses and reconcile rotation through the production JS adapter.
                        script = """
                          import { createOperations } from './admin/operations.mjs';
                          const root = process.argv[1];
                          const ops = createOperations({ libraryPath: root + '/music', controlSocket: root + '/control.sock' });
                          console.log(JSON.stringify({ ...await ops.playlists.list(), rotationConfirmed: await ops.reconcileRotation() }));
                        """
                        return json.loads(subprocess.check_output(['node', '--input-type=module', '-e', script, str(root)],
                                                                  cwd=station.parents[1], timeout=10))

                    def public_selection(state):
                        return {key: state[key] for key in ('id', 'revision', 'repeat')}

                    self.assertEqual(json.loads(command('tx.selection')), public_selection(original))
                    replacement = {**original, 'id': str(uuid4()), 'revision': str(uuid4()), 'repeat': False}
                    active_file.write_text(json.dumps(replacement))
                    self.assertEqual(command('tx.playlist'), b'ok')
                    self.assertEqual(json.loads(command('tx.selection')), public_selection(replacement))
                    active_file.write_text('{')
                    self.assertEqual(command('tx.playlist'), b'invalid')
                    self.assertEqual(json.loads(command('tx.selection')), public_selection(replacement))

                    active_file.write_text(json.dumps(original))
                    extra = root / 'music/Extra.flac'
                    extra.write_bytes((root / 'music/Alpha.flac').read_bytes())
                    pending = studio_state()
                    self.assertEqual((pending['activePlaylistId'], pending['requestedPlaylistId'], pending['autoRepeat'],
                                      pending['selectionStatus']), (replacement['id'], original['id'], False, 'unconfirmed'))
                    self.assertTrue(pending['rotationConfirmed'])
                    self.assertIn(str(extra), json.loads(command('fixture.library')))
                    self.assertEqual(command('tx.playlist'), b'ok')
                    extra.unlink()
                    self.assertEqual(command('tx.sync_library'), b'ok')
                    self.assertNotIn(str(extra), json.loads(command('fixture.library')))
                    restored = studio_state()
                    self.assertTrue(restored['rotationConfirmed'])
                    self.assertEqual((restored['activePlaylistId'], restored['requestedPlaylistId'], restored['autoRepeat'],
                                      restored['selectionStatus']), (original['id'], original['id'], True, 'confirmed'))
                    candidate = {**replacement, 'revision': str(uuid4())}
                    (root / 'playlists/scheduled.json').write_text(json.dumps(candidate))

                    def schedule(revision, deadline):
                        return command('tx.scheduled_start ' + json.dumps(dict(revision=revision, deadline=deadline)))

                    self.assertEqual(schedule(candidate['revision'], int(time.time()) - 1), b'expired')
                    self.assertEqual(schedule(str(uuid4()), int(time.time()) + 30), b'invalid')
                    self.assertEqual(json.loads(command('tx.selection')), public_selection(original))
                    self.assertEqual(command('tx.status'), b'stopped')
                    expire_marker.touch()
                    self.assertEqual(schedule(candidate['revision'], int(time.time()) + 30), b'selected-expired')
                    self.assertEqual(command('tx.status'), b'stopped')
                    self.assertEqual(json.loads(command('tx.selection')), public_selection(candidate))
                    expire_marker.unlink()
                    self.assertEqual(schedule(candidate['revision'], int(time.time()) + 30), b'ok')
                    self.assertEqual(json.loads(command('tx.selection')), public_selection(candidate))
                    self.assertNotEqual(command('tx.status'), b'stopped')
                finally:
                    process.terminate()
                    process.wait(timeout=10)
            capture_thread.join(timeout=3)
            decoded = subprocess.run(['ffmpeg', '-v', 'error', '-i', 'pipe:0', '-f', 's16le', '-ac', '2', 'pipe:1'],
                                     input=ogg, capture_output=True, check=True)
            pcm = array.array('h', decoded.stdout)[::2]
            self.assertGreater(len(pcm), 230000)
            observed = [i for i in range(1, len(pcm)) if abs(pcm[i] - pcm[i-1]) > 2000]
            expected = sorted({r['sample'] - state['zero'] for r in state['cues'] if r['sample'] > state['zero']})
            self.assertEqual(observed[:3], expected[:3])
            self.assertEqual([expected[1] - expected[0], expected[2] - expected[1]], [103799, 48533])


if __name__ == '__main__':
    unittest.main()
