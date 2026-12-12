"""A small QR code maker (byte mode, error correction M, versions 1-6: up to 106 bytes), so a phone can scan the setup
link off the laptop screen. No extra packages needed. Follows ISO/IEC 18004; based on the
well-known public-domain "QR Code generator" algorithm by Project Nayuki.
"""

# Error correction level M, indexed by version (index 0 unused).
_ECC_PER_BLOCK = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22]
_NUM_BLOCKS = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5]
_ECL_FORMAT_BITS = 0  # M
_MASK = 0


def _raw_modules(ver):
    result = (16 * ver + 128) * ver + 64
    if ver >= 2:
        n = ver // 7 + 2
        result -= (25 * n - 10) * n - 55
        if ver >= 7:
            result -= 36
    return result


def _data_codewords(ver):
    return _raw_modules(ver) // 8 - _ECC_PER_BLOCK[ver] * _NUM_BLOCKS[ver]


def _gf_mul(x, y):
    z = 0
    for i in reversed(range(8)):
        z = (z << 1) ^ ((z >> 7) * 0x11D)
        z ^= ((y >> i) & 1) * x
    return z


def _rs_divisor(degree):
    result = [0] * (degree - 1) + [1]
    root = 1
    for _ in range(degree):
        for j in range(len(result)):
            result[j] = _gf_mul(result[j], root)
            if j + 1 < len(result):
                result[j] ^= result[j + 1]
        root = _gf_mul(root, 0x02)
    return result


def _rs_remainder(data, divisor):
    result = [0] * len(divisor)
    for b in data:
        factor = b ^ result.pop(0)
        result.append(0)
        for i, coef in enumerate(divisor):
            result[i] ^= _gf_mul(coef, factor)
    return result


def _alignment_positions(ver, size):
    if ver == 1:
        return []
    n = ver // 7 + 2
    step = (ver * 4 + n * 2 + 1) // (n * 2 - 2) * 2
    result = []
    pos = size - 7
    while len(result) < n - 1:
        result.insert(0, pos)
        pos -= step
    return [6] + result


def _bits_get(x, i):
    return (x >> i) & 1 != 0


def make(text):
    """Return the QR code for `text` as a list of rows of booleans (True = dark)."""
    data = text.encode("utf-8")
    ver = next((v for v in range(1, 7) if 4 + 8 + len(data) * 8 <= _data_codewords(v) * 8), None)
    if ver is None:
        raise ValueError("text too long for this QR maker")
    cap = _data_codewords(ver) * 8
    bits = []

    def put(val, n):
        bits.extend((val >> i) & 1 for i in reversed(range(n)))

    put(0b0100, 4)  # byte mode
    put(len(data), 8)  # character count (8 bits for versions 1-9)
    for b in data:
        put(b, 8)
    put(0, min(4, cap - len(bits)))
    put(0, (8 - len(bits) % 8) % 8)
    pad = 0xEC
    while len(bits) < cap:
        put(pad, 8)
        pad ^= 0xEC ^ 0x11
    codewords = [int("".join(map(str, bits[i:i + 8])), 2) for i in range(0, len(bits), 8)]

    # Split into blocks, add error correction, interleave.
    num_blocks, ecc_len = _NUM_BLOCKS[ver], _ECC_PER_BLOCK[ver]
    raw = _raw_modules(ver) // 8
    num_short = num_blocks - raw % num_blocks
    short_len = raw // num_blocks
    divisor = _rs_divisor(ecc_len)
    blocks, k = [], 0
    for i in range(num_blocks):
        n = short_len - ecc_len + (0 if i < num_short else 1)
        dat = codewords[k:k + n]
        k += n
        ecc = _rs_remainder(dat, divisor)
        if i < num_short:
            dat.append(0)
        blocks.append(dat + ecc)
    final = []
    for i in range(len(blocks[0])):
        for j, blk in enumerate(blocks):
            if i != short_len - ecc_len or j >= num_short:
                final.append(blk[i])

    size = ver * 4 + 17
    mod = [[False] * size for _ in range(size)]
    fn = [[False] * size for _ in range(size)]

    def setf(x, y, dark):
        mod[y][x] = dark
        fn[y][x] = True

    for i in range(size):  # timing patterns
        setf(6, i, i % 2 == 0)
        setf(i, 6, i % 2 == 0)
    for cx, cy in ((3, 3), (size - 4, 3), (3, size - 4)):  # finder patterns + separators
        for dy in range(-4, 5):
            for dx in range(-4, 5):
                x, y = cx + dx, cy + dy
                if 0 <= x < size and 0 <= y < size:
                    setf(x, y, max(abs(dx), abs(dy)) not in (2, 4))
    pos = _alignment_positions(ver, size)
    last = len(pos) - 1
    for i, ax in enumerate(pos):
        for j, ay in enumerate(pos):
            if (i, j) in ((0, 0), (0, last), (last, 0)):
                continue
            for dy in range(-2, 3):
                for dx in range(-2, 3):
                    setf(ax + dx, ay + dy, max(abs(dx), abs(dy)) != 1)

    # Format bits (error correction level + mask), both copies.
    fdata = _ECL_FORMAT_BITS << 3 | _MASK
    rem = fdata
    for _ in range(10):
        rem = (rem << 1) ^ ((rem >> 9) * 0x537)
    fbits = (fdata << 10 | rem) ^ 0x5412
    for i in range(6):
        setf(8, i, _bits_get(fbits, i))
    setf(8, 7, _bits_get(fbits, 6))
    setf(8, 8, _bits_get(fbits, 7))
    setf(7, 8, _bits_get(fbits, 8))
    for i in range(9, 15):
        setf(14 - i, 8, _bits_get(fbits, i))
    for i in range(8):
        setf(size - 1 - i, 8, _bits_get(fbits, i))
    for i in range(8, 15):
        setf(8, size - 15 + i, _bits_get(fbits, i))
    setf(8, size - 8, True)

    # Data, in the zig-zag order, then the mask.
    i = 0
    right = size - 1
    while right >= 1:
        if right == 6:
            right = 5
        for vert in range(size):
            for j in range(2):
                x = right - j
                upward = (right + 1) & 2 == 0
                y = size - 1 - vert if upward else vert
                if not fn[y][x] and i < len(final) * 8:
                    mod[y][x] = _bits_get(final[i >> 3], 7 - (i & 7))
                    i += 1
        right -= 2
    for y in range(size):
        for x in range(size):
            if not fn[y][x] and (x + y) % 2 == 0:  # mask 0
                mod[y][x] = not mod[y][x]
    return mod


def svg(text, scale=8, border=4):
    m = make(text)
    n = len(m) + border * 2
    path = "".join(f"M{x + border},{y + border}h1v1h-1z" for y, row in enumerate(m) for x, d in enumerate(row) if d)
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {n} {n}" width="{n * scale}" height="{n * scale}" '
            f'shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/>'
            f'<path d="{path}" fill="#000"/></svg>')
