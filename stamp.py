#!/usr/bin/env python3
"""CSS・JS の参照に中身から作った番号（?v=…）を付ける。
assets/ の .css / .js を変えたら、コミット前に `python3 stamp.py` を実行する。
（番号が変わるので、スマホに残った古いファイルが使われなくなる）"""
import glob, hashlib, os, re
def sub(m):
    path = m.group(2)
    if not os.path.exists(path): return m.group(0)
    return '%s"%s?v=%s"' % (m.group(1), path, hashlib.md5(open(path, 'rb').read()).hexdigest()[:8])
for f in sorted(glob.glob('*.html')):
    s = open(f, encoding='utf8').read()
    t = re.sub(r'((?:href|src)=)"(assets/[^"?]+\.(?:css|js))(?:\?v=[^"]*)?"', sub, s)
    if t != s: open(f, 'w', encoding='utf8').write(t); print('stamped', f)
