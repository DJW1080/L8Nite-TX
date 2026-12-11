"""Run with python3 -B tests/phone_alignment.py."""

import array
import importlib.util
from pathlib import Path
import random
import subprocess
import sys
import tempfile
import unittest
import wave


TOOL = Path(__file__).resolve().parents[1] / 'tools/phone-alignment.py'
spec = importlib.util.spec_from_file_location('alignment', TOOL)
alignment = importlib.util.module_from_spec(spec)
spec.loader.exec_module(alignment)
RATE = alignment.RATE


def varied_audio(seconds, seed):
    rng = random.Random(seed)
    samples = []
    for i in range(RATE * seconds):
        if i % 280 == 0:
            gain = rng.choice([500, 1500, 6000, 12000])
        samples.append(rng.randint(-gain, gain))
    return samples


class AcousticAlignment(unittest.TestCase):
    def test_signed_delays_on_one_capture_clock(self):
        source = varied_audio(32, 17)
        pcm = array.array('h')
        for i, pc in enumerate(source[:28 * RATE]):
            if i < 2 * RATE:
                phone = pc // 100
            elif i < 4 * RATE:
                phone, pc = pc, pc // 100
            else:
                delay_ms = 155 if i < 16 * RATE else -85
                phone = source[i - delay_ms * RATE // 1000] // 2
            pcm.extend((pc, phone))
        if sys.byteorder != 'little':
            pcm.byteswap()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'speakers.wav'
            with wave.open(str(path), 'wb') as out:
                out.setparams((2, 2, RATE, 0, 'NONE', ''))
                out.writeframes(pcm.tobytes())
            report = subprocess.check_output([sys.executable, '-B', str(TOOL), str(path), '--at', '4', '16',
                                              '--pc-only', '0', '--phone-only', '2'], text=True)
            self.assertIn('phone minus PC +155 ms', report)
            self.assertIn('phone minus PC -85 ms', report)

    def test_inconclusive_windows_and_invalid_isolation(self):
        source = varied_audio(12, 27)
        repeated = source[:RATE // 2] * 24
        cases = [(source, [0] * len(source)), (source, varied_audio(12, 47)), (repeated, repeated),
                 (source, source[:6 * RATE] + source[6 * RATE - 1000:-1000])]
        for pc, phone in cases:
            with self.assertRaises(ValueError):
                alignment.measure(pc, phone)
        with self.assertRaisesRegex(ValueError, 'isolation'):
            alignment.isolation([source, source], 0)
        with self.assertRaisesRegex(ValueError, 'microphone bleed'):
            alignment.measure(source, [s // 100 for s in source], separation=[40, 40])


if __name__ == '__main__':
    unittest.main()
