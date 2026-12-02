// SPDX-License-Identifier: MIT
pragma solidity >=0.8.19 <0.9.0;

import {ModInv} from "crypto-lib/src/modular/SCL_modular.sol";
// wildcard: brings the SCL_EIP6565 library plus the file-level curve constant d
// and SqrtMod used below into scope
import "crypto-lib/src/lib/libSCL_EIP6565.sol";

/// Ed25519 with libsodium 1.0.18's exact acceptance rules: canonical
/// decompression and small-order rejection here, the group equation over
/// SCL's audited primitives. Deviation list (each reject-only and fail-closed;
/// the evidence for each entry is in docs/CRYPTO_SPEC.md, Signature
/// acceptance):
/// 1. s == 0 is rejected (libsodium's canonicity check admits it). No
///    accepting witness is feasibly constructible on either side; the
///    evidence is the oracle's scalar-boundary characterization and that
///    argument.
/// 2. Retired. Mixed-order public keys verify exactly as libsodium verifies
///    them; the number is not reused.
/// 3. The twenty public keys in isWeakKey are refused at expansion, so they
///    can never be registered. libsodium accepts honest signatures under all
///    twenty; for fourteen the vendored multiplier's precomputed table is
///    wrong, and the other six are their negations, kept so the set is
///    closed under negation. Witnessed both ways: two oracle-accepted
///    signatures per key refused, accepted controls beside them. Every other
///    key verifies iff libsodium verifies.
library Ed25519 {
    // RFC 8032 §5.1: p = 2^255 - 19 (field prime),
    // L = 2^252 + 27742317777372353535851937790883648493 (group order)
    uint256 internal constant P = 0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffed;
    // slither-disable-next-line too-many-digits
    uint256 internal constant L = 0x1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3ed;
    // low 255 bits: strips the x-sign bit of a little-endian point encoding
    uint256 internal constant MASK255 = 0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff;

    /// libsodium ge25519_is_canonical + ge25519_has_small_order on a little-endian
    /// point encoding (sign bit already the top bit). The p and p+1 blacklist
    /// entries are subsumed by the y >= P canonicity check.
    function canonicalNonSmallOrder(uint256 leEncoded) internal pure returns (bool) {
        uint256 y = leEncoded & MASK255;
        if (y >= P) return false;
        if (y == 0 || y == 1 || y == P - 1) return false; // orders 4, 1, 2
        // the two order-8 encodings from libsodium's blacklist, as LE integers
        if (y == 0x05fc536d880238b13933c6d305acdfd5f098eff289f4c345b027b2c28f95e826) return false;
        if (y == 0x7a03ac9277fdc74ec6cc392cfa53202a0f67100d760b3cba4fd84d3d706a17c7) return false;
        return true;
    }

    /// Deviation 3: the raw encodings (transmitted byte order, read as a
    /// big-endian word) of the fourteen keys for which the multiplier's
    /// precomputation adds a point to itself or its negation once the key is
    /// negated for verification, and their six negations. Derived from every
    /// step of the vendored precomputation sequence by
    /// scripts/gen_weak_keys.py and recomputed from the curve by
    /// test/WeakKeys.t.sol; never edited by hand.
    function isWeakKey(bytes32 rawPk) internal pure returns (bool) {
        uint256 w = uint256(rawPk);
        return w == 0x5866666666666666666666666666666666666666666666666666666666666666 // G
            || w == 0x58666666666666666666666666666666666666666666666666666666666666e6 // -G
            || w == 0xc9a3f86aae465f0e56513864510f3997561fa2c9e85ea21dc2292309f3cd6022 // 2G
            || w == 0xc9a3f86aae465f0e56513864510f3997561fa2c9e85ea21dc2292309f3cd60a2 // -2G
            || w == 0xd4b4f5784868c3020403246717ec169ff79e26608ea126a1ab69ee77d1b16712 // 3G
            || w == 0xd4b4f5784868c3020403246717ec169ff79e26608ea126a1ab69ee77d1b16792 // -3G
            || w == 0xac1999070321b2c6309cc8e31aa89a8b3baa75b5f8febf47855555a3e744bcf0 // G/2
            || w == 0xac1999070321b2c6309cc8e31aa89a8b3baa75b5f8febf47855555a3e744bc70 // -G/2
            || w == 0xcb4269bd5ec3fbfb90bd3d1a992a667eb6976a8b72c0006df95ffd03a12cdfb5 // 3G/2
            || w == 0xcb4269bd5ec3fbfb90bd3d1a992a667eb6976a8b72c0006df95ffd03a12cdf35 // -3G/2
            || w == 0xa57766449a934461866051263c8785663857640e5a32d702f21e085bc31a0283 // G/3
            || w == 0xa57766449a934461866051263c8785663857640e5a32d702f21e085bc31a0203 // -G/3
            || w == 0x1647882d2be18721a0953ecee003dc765fbd1b0bf0a5370ba29a1599c952cf56 // 2G/3
            || w == 0x1647882d2be18721a0953ecee003dc765fbd1b0bf0a5370ba29a1599c952cfd6 // -2G/3
            || w == 0x9599999999999999999999999999999999999999999999999999999999999999 // G + T2
            || w == 0x9599999999999999999999999999999999999999999999999999999999999919 // -G + T2
            || w == 0x41e666f8fcde4d39cf63371ce5576574c4558a4a070140b87aaaaa5c18bb430f // G/2 + T2
            || w == 0x41e666f8fcde4d39cf63371ce5576574c4558a4a070140b87aaaaa5c18bb438f // -G/2 + T2
            || w == 0x22bd9642a13c04046f42c2e566d59981496895748d3fff9206a002fc5ed3204a // 3G/2 + T2
            || w == 0x22bd9642a13c04046f42c2e566d59981496895748d3fff9206a002fc5ed320ca; // -3G/2 + T2
    }

    /// Canonical decompression per ref10 ge25519_frombytes, then conversion to
    /// SCL's Weierstrass form. Accepts ONLY the raw 32-byte key; every derived
    /// value is computed here, never caller-supplied. A y with no square root
    /// reverts inside the vendored SqrtMod (its non-residue error code); the
    /// blacklist above has already refused y = +-1, the only encodings with
    /// x = 0, so ref10's "-0" rule needs no line of its own.
    function expand(bytes32 rawPk) internal returns (uint256 wx, uint256 wy, bool ok) {
        uint256 le = swap256(uint256(rawPk));
        if (!canonicalNonSmallOrder(le)) return (0, 0, false);
        uint256 sign = le >> 255;
        uint256 y = le & MASK255;
        uint256 y2 = mulmod(y, y, P);
        // x^2 = (y^2 - 1) / (d*y^2 + 1); the denominator is never 0 (-1/d is not square)
        uint256 x2 = mulmod(addmod(y2, P - 1, P), ModInv(addmod(mulmod(d, y2, P), 1, P), P), P);
        uint256 x = SqrtMod(x2);
        if ((x & 1) != sign) x = P - x;
        if (isWeakKey(rawPk)) return (0, 0, false);
        (wx, wy) = SCL_EIP6565.Edwards2WeierStrass(x, y);
        ok = true;
    }

    /// Verification over an already-expanded key. kpubC is the raw 32-byte key
    /// read as a big-endian word (what the challenge hash needs); r and s are the
    /// raw signature halves in transmitted byte order. Accepts iff
    /// [s]B - [k]A recompresses to r, with k = SHA-512(r || A || M) mod L.
    function verify(uint256 wx, uint256 wy, uint256 kpubC, bytes32 r, bytes32 s, bytes memory sigStructure)
        internal
        view
        returns (bool)
    {
        uint256 sInt = swap256(uint256(s));
        if (sInt == 0 || sInt >= L) return false;
        // libsodium rejects small-order R explicitly and non-canonical R via its
        // final byte-compare; rejecting both up front is acceptance-set-equivalent
        if (!canonicalNonSmallOrder(swap256(uint256(r)))) return false;
        uint256 k = SCL_EIP6565.HashInternal(uint256(r), kpubC, string(sigStructure));
        // -[k]A as the full-point negation (Weierstrass y -> p - y) with scalar
        // k: a torsion component of A negates with the rest of the point, where
        // [L - k]A would leave it multiplied by L mod 8 = 5
        uint256[6] memory q = [wx, P - wy, P, a, gx, gy];
        (uint256 x, uint256 y) = ecGenMulmuladdB4W(q, sInt, k);
        // a neutral accumulator normalises to (0, 0), which is not on the curve
        // (b != 0) and would otherwise recompress to a non-neutral encoding;
        // libsodium never accepts a neutral recomputation, its encoding being
        // small-order
        if (x == 0 && y == 0) return false;
        (x, y) = SCL_EIP6565.WeierStrass2Edwards(x, y);
        return SCL_sha512.Swap256(SCL_EIP6565.edCompress([x, y])) == uint256(r);
    }

    function swap256(uint256 x) internal pure returns (uint256 r) {
        for (uint256 i = 0; i < 32; i++) {
            r = (r << 8) | ((x >> (8 * i)) & 0xff);
        }
    }
}
