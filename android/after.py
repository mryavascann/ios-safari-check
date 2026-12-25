"""Takes the untouched recording and hides the private backup card in it, frame by frame. Nothing is cut or sped up,
except in the short looping picture, whose speed is written down."""
import json, math, os, re, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
import cv2
import numpy as np

out = sys.argv[1]
at = lambda name: os.path.join(out, name)
result = json.load(open(at('result.json'), encoding='utf-8'))
start = result['recordedFrom']
window = result.get('phoneWindow', {'x': 0, 'y': 24, 'scale': 1, 'width': 520, 'height': 1040})
events = {}
for event in result['events']:
    events.setdefault(event['name'], event['at'] - start)

video = cv2.VideoCapture(at('ham.mp4'))
fps = video.get(cv2.CAP_PROP_FPS)
total = int(video.get(cv2.CAP_PROP_FRAME_COUNT))
width, height = int(video.get(3)), int(video.get(4))
seconds = total / fps

BEFORE, AFTER, EDGE = 0.75, 0.45, 16     # what is on the glass is later than what the page says
TOP = 33                                 # under the phone's own status bar; the browser's bar slides away when the page moves
WHOLE = {'left': 0, 'right': window['width'] / window['scale'], 'top': TOP, 'bottom': window['height'] / window['scale']}
samples = [(entry['at'] - start, WHOLE if entry['box'] == 'unknown' else entry['box']) for entry in result.get('card', [])]

first_seen = min((when for when, box in samples if box), default=0) - 0.15   # the press that makes the card stays in sight


def hidden(t):
    """The part of the picture the card may be in at this moment, or None."""
    if t < first_seen:
        return None
    near = [box for when, box in samples if t - BEFORE <= when <= t + AFTER and box]
    if not near:
        return None
    x1 = min(box['left'] for box in near) - EDGE
    y1 = max(TOP, min(box['top'] for box in near) - EDGE)
    x2 = max(box['right'] for box in near) + EDGE
    y2 = max(box['bottom'] for box in near) + EDGE
    scale = window['scale']
    left, right = window['x'] + x1 * scale, window['x'] + x2 * scale
    top, bottom = window['y'] + y1 * scale, window['y'] + y2 * scale
    left, right = max(window['x'], left), min(window['x'] + window['width'], right)
    top, bottom = max(window['y'], top), min(window['y'] + window['height'], bottom)
    if right - left < 2 or bottom - top < 2:
        return None
    return int(left), int(top), int(math.ceil(right)), int(math.ceil(bottom))


def cover(frame, box):
    x1, y1, x2, y2 = box
    part = frame[y1:y2, x1:x2]
    small = cv2.resize(part, (max(1, (x2 - x1) // 26), max(1, (y2 - y1) // 26)), interpolation=cv2.INTER_AREA)
    frame[y1:y2, x1:x2] = cv2.GaussianBlur(cv2.resize(small, (x2 - x1, y2 - y1), interpolation=cv2.INTER_LINEAR), (0, 0), 9)


def encode(crf, target):
    video.set(cv2.CAP_PROP_POS_FRAMES, 0)
    writer = subprocess.Popen(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-s', f'{width}x{height}', '-r', str(fps), '-i', '-',
                               '-an', '-c:v', 'libx264', '-preset', 'medium', '-crf', str(crf), '-pix_fmt', 'yuv420p', '-movflags', '+faststart', target], stdin=subprocess.PIPE)
    covered = []
    index = 0
    while True:
        ok, frame = video.read()
        if not ok:
            break
        box = hidden(index / fps)
        if box:
            cover(frame, box)
            covered.append((round(index / fps, 3), box))
        writer.stdin.write(frame.tobytes())
        index += 1
    writer.stdin.close()
    if writer.wait():
        raise SystemExit('the encoder stopped')
    return index, covered


final = at('tek-cekim.mp4')
crf = 19
while True:
    frames, covered = encode(crf, final)
    size = os.path.getsize(final)
    print(f'quality {crf}: {frames} frames, {size / 1e6:.1f} MB')
    if size < 9.6e6 or crf >= 32:
        break
    crf += 3


def qr_frames(path, first, last):
    """Frames in which the card's QR code can be read on the phone. It carries the card's words, so its content tells it from
    the registration's code, which is meant to be read and may appear at the end of this span. Without the words every code counts."""
    words = [entry['word'] for entry in result.get('privateWords', [])]
    private = lambda text: len(words) < 12 or sum(bool(re.search(rf'\b{word}\b', text.lower())) for word in words) >= 3
    clip = cv2.VideoCapture(path)
    detector = cv2.QRCodeDetector()
    clip.set(cv2.CAP_PROP_POS_MSEC, max(0, first) * 1000)
    seen, other, looked = [], 0, 0
    while clip.get(cv2.CAP_PROP_POS_MSEC) / 1000 <= last:
        ok, frame = clip.read()
        if not ok:
            break
        part = frame[window['y']:window['y'] + window['height'], window['x']:window['x'] + window['width']]
        looked += 1
        try:
            text, *_ = detector.detectAndDecode(part)
        except cv2.error:
            text = ''
        if text and not private(text):
            other += 1
        elif text:
            seen.append(round(clip.get(cv2.CAP_PROP_POS_MSEC) / 1000, 2))
    return {'frames': looked, 'readable': len(seen), 'at': seen[:6], 'registrationReadable': other}


def words_read(path, first, last):
    """The card's words and key that a text reader still finds in the phone's picture, frame by frame."""
    private = [entry['word'] for entry in result.get('privateWords', []) if not entry['alsoOnThePage']]
    clip = cv2.VideoCapture(path)
    clip.set(cv2.CAP_PROP_POS_MSEC, max(0, first) * 1000)

    def read(job):
        when, png = job
        text = subprocess.run(['tesseract', '-', '-', '--psm', '11'], input=png, capture_output=True, env={**os.environ, 'OMP_THREAD_LIMIT': '1'}).stdout.decode('utf-8', 'ignore')
        found = {word for word in private if re.search(rf'\b{word}\b', text.lower())}
        if re.search(r'\bS[A-Z2-7]{16,}', text):
            found.add('key')
        return when, sorted(found)

    jobs = []
    while True:
        when = clip.get(cv2.CAP_PROP_POS_MSEC) / 1000
        ok, frame = clip.read()
        if not ok or when > last:
            break
        if len(jobs) == 0 or when - jobs[-1][0] > 0.06:
            part = frame[window['y']:window['y'] + window['height'], window['x']:window['x'] + window['width']]
            jobs.append((round(when, 2), cv2.imencode('.png', cv2.resize(part, None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC))[1].tobytes()))
    with ThreadPoolExecutor(4) as pool:
        answers = list(pool.map(read, jobs))
    hits = [(when, len(found)) for when, found in answers if found]
    return {'words': len(private), 'frames': len(jobs), 'framesWithPrivateText': len(hits), 'at': hits[:8]}


report = {'seconds': round(seconds, 2), 'fps': fps, 'frames': frames, 'crf': crf, 'bytes': os.path.getsize(final)}
if covered:
    first, last = covered[0][0], covered[-1][0]
    report['hidden'] = {'from': first, 'to': last, 'frames': len(covered)}
    report['qrInRaw'] = qr_frames(at('ham.mp4'), first, last)
    report['qrInHidden'] = qr_frames(final, first, last)
    report['textInRaw'] = words_read(at('ham.mp4'), first - 0.5, last + 0.5)
    report['textInHidden'] = words_read(final, first - 0.5, last + 0.5)


def sum_at_end(path, wanted, tail=4.0):
    """Whether the sum can be read on the phone in the finished video itself, twice a second until the last frame."""
    clip, found, looked = cv2.VideoCapture(path), 0, 0
    for step in range(int(tail * 2)):
        clip.set(cv2.CAP_PROP_POS_FRAMES, max(0, total - 2 - int(step * fps / 2)))
        ok, frame = clip.read()
        if not ok:
            continue
        looked += 1
        part = frame[window['y']:window['y'] + window['height'], window['x']:window['x'] + window['width']]
        png = cv2.imencode('.png', cv2.resize(part, None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC))[1].tobytes()
        text = subprocess.run(['tesseract', '-', '-', '--psm', '11'], input=png, capture_output=True).stdout.decode('utf-8', 'ignore')
        found += bool(re.search(wanted.replace('.', '[.,]'), text)) and 'Airplane mode' not in text
    return {'frames': looked, 'readable': found}


if result.get('balanceReadInPicture'):
    report['sumOnThePhoneAtTheEnd'] = sum_at_end(final, result['balanceReadInPicture'])

HOLD = 1.6   # the looping picture rests on its last frame, so that the sum can be read
speed = max(1, math.ceil(seconds / 15 * 2) / 2)
for rate, wide, colours in ((15, 1000, 256), (12, 1000, 200), (12, 960, 160), (10, 960, 128), (8, 960, 96), (8, 900, 64)):
    subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-i', final, '-filter_complex',
                    f'setpts=PTS/{speed},fps={rate},tpad=stop_mode=clone:stop_duration={HOLD},scale={wide}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors={colours}:stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle',
                    '-loop', '0', at('readme.gif')], check=True)
    if os.path.getsize(at('readme.gif')) < 7.8e6:
        break
report['gif'] = {'speed': speed, 'fps': rate, 'width': wide, 'colours': colours, 'seconds': round(seconds / speed + HOLD, 1), 'restsOnLastFrame': HOLD, 'bytes': os.path.getsize(at('readme.gif'))}

os.makedirs(at('kareler'), exist_ok=True)
pictures = [
    ('1-ucak-modu-aciliyor', 'airplane mode on', 1.0), ('2-internetsiz-sayfa', 'page opened in airplane mode', 1.2), ('3-yedek-karti-bulanik', 'key created', 2.4),
    ('4-kayit-kodu', 'card is gone', 1.5), ('5-panel-kamerasi', 'code read by the camera', -0.25), ('6-ayni-kod', 'code read by the camera', 1.8),
    ('7-odendi-telefon-ucak-modunda', 'paid', 2.0), ('8-telefonda-bakiye', 'balance on the phone', 2.5),
]
for name, event, later in pictures:
    if event in events:
        subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-ss', str(max(0, events[event] + later)), '-i', final, '-frames:v', '1', at(f'kareler/{name}.png')], check=True)
json.dump(report, open(at('after.json'), 'w'), indent=1)
print(json.dumps(report))
