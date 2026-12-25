"""Takes the untouched recording and hides the private backup card in it, frame by frame. Nothing is cut or sped up,
except in the short looping picture, whose speed is written down."""
import json, math, os, subprocess, sys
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

BEFORE, AFTER, EDGE = 1.0, 0.45, 16      # what is on the glass is later than what the page says
WHOLE = {'left': 0, 'right': window['width'] / window['scale'], 'top': 84, 'bottom': window['height'] / window['scale']}
samples = [(entry['at'] - start, WHOLE if entry['box'] == 'unknown' else entry['box']) for entry in result.get('card', [])]


def hidden(t):
    """The part of the picture the card may be in at this moment, or None."""
    near = [box for when, box in samples if t - BEFORE <= when <= t + AFTER and box]
    if not near:
        return None
    x1 = min(box['left'] for box in near) - EDGE
    y1 = max(84, min(box['top'] for box in near) - EDGE)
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
    """How many frames in which a QR code can be read on the phone. The registration's own is expected later, the card's never."""
    clip = cv2.VideoCapture(path)
    detector = cv2.QRCodeDetector()
    clip.set(cv2.CAP_PROP_POS_MSEC, max(0, first) * 1000)
    seen, looked = [], 0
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
        if text:
            seen.append(round(clip.get(cv2.CAP_PROP_POS_MSEC) / 1000, 2))
    return {'frames': looked, 'readable': len(seen), 'at': seen[:6]}


report = {'seconds': round(seconds, 2), 'fps': fps, 'frames': frames, 'crf': crf, 'bytes': os.path.getsize(final)}
if covered:
    first, last = covered[0][0], covered[-1][0]
    report['hidden'] = {'from': first, 'to': last, 'frames': len(covered)}
    report['qrInRaw'] = qr_frames(at('ham.mp4'), first, last)
    report['qrInHidden'] = qr_frames(final, first, last)

speed = max(1, math.ceil(seconds / 14 * 2) / 2)
for rate, wide, colours in ((12, 960, 160), (10, 960, 128), (8, 960, 96), (8, 900, 64)):
    subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-i', final, '-filter_complex',
                    f'setpts=PTS/{speed},fps={rate},scale={wide}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors={colours}:stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle',
                    '-loop', '0', at('readme.gif')], check=True)
    if os.path.getsize(at('readme.gif')) < 7.8e6:
        break
report['gif'] = {'speed': speed, 'fps': rate, 'width': wide, 'colours': colours, 'seconds': round(seconds / speed, 1), 'bytes': os.path.getsize(at('readme.gif'))}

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
