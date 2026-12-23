"""
Turns a person's voice into a creature's, the way films and games do it: deeper, from a bigger throat,
with another voice an octave below and a growl. Works on finished sound, one phrase at a time.
"""
import numpy as np

# How far to go: pitch and throat size (1 = as it was), the voice an octave down, the growl, the grit.
STRENGTHS = {
    1: (0.86, 0.15, 0.20, 1.3),
    2: (0.75, 0.30, 0.38, 2.0),
    3: (0.65, 0.45, 0.55, 3.0),
}


def stretch(sound, length):
    """The same sound over a different time, at the same pitch, by overlapping short pieces that match up."""
    hop, reach = 600, 300
    size = hop * 2
    if len(sound) < size + reach * 2 or length < size:
        return np.interp(np.linspace(0, len(sound) - 1, length), np.arange(len(sound)), sound)
    window = np.hanning(size + 1)[:size]
    out = np.zeros(length + size * 2)
    weight = np.zeros_like(out)
    padded = np.concatenate([np.zeros(reach), sound, np.zeros(size * 2 + reach)])
    speed = len(sound) / length
    at = reach
    for n in range(length // hop + 1):
        if n:
            follows = padded[at + hop:at + hop + size]          # what would have come next
            near = int(n * hop * speed)                         # where we should be by now, give or take "reach"
            found = padded[near:near + size + reach * 2]
            if len(follows) < size or len(found) < size:
                break
            match = np.correlate(found, follows, "valid")
            power = np.convolve(found ** 2, np.ones(size), "valid")
            at = near + int(np.argmax(match / np.sqrt(power + 1e-6)))
        piece = padded[at:at + size]
        out[n * hop:n * hop + len(piece)] += piece * window[:len(piece)]
        weight[n * hop:n * hop + len(piece)] += window[:len(piece)]
    return (out / np.maximum(weight, 0.1))[:length]


def deeper(sound, ratio):
    """Lower, and from a bigger throat, in the same time."""
    slow = np.interp(np.arange(int(len(sound) / ratio)) * ratio, np.arange(len(sound)), sound)
    return stretch(slow, len(sound))


def creature(sound, strength, rate=24000):
    if strength not in STRENGTHS or len(sound) < rate // 20:
        return sound
    ratio, below, growl, grit = STRENGTHS[strength]
    before = np.sqrt(np.mean(np.square(sound, dtype=np.float64)))
    if before < 1e-4:
        return sound
    voice = deeper(sound.astype(np.float64), ratio)
    voice = voice + below * deeper(voice, 0.5)
    # A growl is the throat fluttering, never quite evenly, some tens of times a second.
    chance = np.random.default_rng(len(sound))
    points = len(voice) // 480 + 2
    wander = np.interp(np.arange(len(voice)), np.arange(points) * 480, chance.uniform(38, 72, points))
    flutter = 0.5 + 0.5 * np.sin(2 * np.pi * np.cumsum(wander) / rate)
    voice = voice * (1 - growl * flutter)
    voice = np.tanh(voice / (np.abs(voice).max() + 1e-9) * grit)
    voice *= before / np.sqrt(np.mean(voice ** 2))
    peak = np.abs(voice).max()
    if peak > 0.95:
        voice *= 0.95 / peak
    return voice.astype(np.float32)
