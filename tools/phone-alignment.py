"""Measure phone-minus-PC speaker delay in a local stereo recording."""

import argparse
import array
import math
from pathlib import Path
import statistics
import subprocess
import sys


RATE = 8000
STEP_MS = 5
WINDOW = 12
MAX_LAG = 2000 // STEP_MS


def decode(path, start, seconds):
    pcm = subprocess.run([
        'ffmpeg', '-nostdin', '-v', 'error', '-ss', str(start), '-protocol_whitelist', 'file,pipe',
        '-i', str(path), '-map', '0:a:0', '-t', str(seconds), '-af', 'highpass=f=350,lowpass=f=3000',
        '-ar', str(RATE), '-f', 's16le', 'pipe:1',
    ], check=True, stdout=subprocess.PIPE).stdout
    samples = array.array('h')
    samples.frombytes(pcm)
    if sys.byteorder != 'little':
        samples.byteswap()
    if len(samples) < RATE * seconds * 2:
        raise ValueError(f'The recording ends before the {seconds}-second window at {start:g}s is complete.')
    return samples[::2], samples[1::2]


def power(samples):
    return sum(x * x for x in samples) / len(samples)


def envelope(channel):
    step = RATE * STEP_MS // 1000
    return [10 * math.log10(max(1, power(channel[i:i + step]))) for i in range(0, len(channel) - step + 1, step)]


def measure(left, right, separation=None):
    reference, phone = envelope(left), envelope(right)
    length = (len(reference) - 2 * MAX_LAG) // 3
    offsets, scores = [], []
    for section in range(3):
        start = MAX_LAG + section * length
        sample = reference[start:start + length]
        mean = statistics.fmean(sample)
        centered = [x - mean for x in sample]
        energy = sum(x * x for x in centered)
        if energy < length:  # Less than 1 dB standard deviation.
            raise ValueError('PC signal has too little variation.')
        correlations = []
        for lag in range(-MAX_LAG, MAX_LAG + 1):
            probe = phone[start + lag:start + lag + length]
            average = statistics.fmean(probe)
            variance = sum((x - average) ** 2 for x in probe)
            score = (sum(a * b for a, b in zip(centered, probe)) / math.sqrt(energy * variance)
                     if variance >= length else 0)
            correlations.append(score)
        peak = max(correlations)
        index = correlations.index(peak)
        competitor = max(score for i, score in enumerate(correlations) if abs(i - index) * STEP_MS >= 50)
        if peak < 0.65 or peak - competitor < 0.08 or abs(index - MAX_LAG) == MAX_LAG:
            raise ValueError(f'Weak or ambiguous match in section {section + 1} (peak {peak:.2f}, alternative {competitor:.2f}).')
        if separation:
            step = RATE * STEP_MS // 1000
            phone_start = start + index - MAX_LAG
            pc_power = power(left[start * step:(start + length) * step])
            phone_power = power(right[phone_start * step:(phone_start + length) * step])
            difference = 10 * math.log10(max(1, pc_power) / max(1, phone_power))
            if difference >= separation[0] - 6 or -difference >= separation[1] - 6:
                raise ValueError(f'One channel is within 6 dB of calibrated microphone bleed in section {section + 1}.')
        offsets.append((index - MAX_LAG) * STEP_MS)
        scores.append(peak)
    if max(offsets) - min(offsets) > 25:
        raise ValueError(f'Offset changed within this window ({offsets} ms).')
    return statistics.median(offsets), min(scores), offsets


def isolation(channels, solo):
    primary = power(channels[solo])
    if primary < 100:
        raise ValueError('Calibration channel is silent or too quiet.')
    separation = 10 * math.log10(primary / max(1, power(channels[1 - solo])))
    if separation < 15:
        raise ValueError(f'Channel isolation is only {separation:.1f} dB. Check microphone placement and channel order.')
    return separation


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('recording', type=Path)
    parser.add_argument('--at', type=float, nargs='+', required=True, metavar='SECOND',
                        help='start of each 12-second measurement window on the recording')
    parser.add_argument('--pc-only', type=float, help='start of two seconds with only the PC sounding')
    parser.add_argument('--phone-only', type=float, help='start of two seconds with only the phone sounding')
    args = parser.parse_args()
    path = args.recording.resolve()
    if not path.is_file():
        parser.error('Choose a local recording.')
    solo_starts = [args.pc_only, args.phone_only]
    if (args.pc_only is None) != (args.phone_only is None):
        parser.error('Supply both solo windows to verify channel isolation.')
    if any(not math.isfinite(s) or s < 0 for s in [*args.at, *solo_starts] if s is not None):
        parser.error('Window starts must be finite, nonnegative seconds.')
    channels = subprocess.check_output([
        'ffprobe', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-select_streams', 'a:0',
        '-show_entries', 'stream=channels', '-of', 'csv=p=0', str(path),
    ], text=True).strip()
    if channels != '2':
        raise ValueError('Record exactly two channels, with PC on the left and phone on the right.')
    separation = []
    if args.pc_only is None:
        print('Channel isolation unverified.')
    else:
        for side, start in enumerate(solo_starts):
            measured = isolation(decode(path, start, 2), side)
            separation.append(measured)
            print(f'{"Phone" if side else "PC"} isolation {measured:.1f} dB')
    failed = False
    for start in args.at:
        try:
            offset, score, parts = measure(*decode(path, start, WINDOW), separation=separation)
            print(f'{start:g}s  phone minus PC {offset:+d} ms  sections {parts} ms  minimum correlation {score:.2f}')
        except ValueError as error:
            failed = True
            print(f'{start:g}s  inconclusive  {error}')
    return int(failed)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        sys.exit(str(error))
