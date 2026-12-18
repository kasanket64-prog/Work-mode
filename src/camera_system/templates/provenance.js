/**
 * Field Note Analyzer - Browser-side SHA-256 & JUMBF/C2PA Content Credentials Inspector.
 * Runs locally inside the browser without uploading private media to third-party services.
 */
(function (global) {
  'use strict';

  const ABSENT_INTERPRETATION =
    'Origin unknown. Absence of embedded Content Credentials does not indicate whether this footage is camera-original or AI-generated.';

  const JUMBF_MP4_UUID = [
    0xd8, 0xfe, 0xc3, 0xd6, 0x1b, 0x0e, 0x48, 0x3c,
    0x92, 0x97, 0x58, 0x28, 0x87, 0x7e, 0xc4, 0x81,
  ];
  const C2PA_ASCII = [0x63, 0x32, 0x70, 0x61]; // "c2pa"

  function bytesToHex(buf) {
    const arr = new Uint8Array(buf);
    let out = '';
    for (let i = 0; i < arr.length; i++) {
      out += arr[i].toString(16).padStart(2, '0');
    }
    return out;
  }

  async function sha256ArrayBuffer(arrayBuffer) {
    if (!global.crypto || !global.crypto.subtle) {
      return null;
    }
    const digest = await global.crypto.subtle.digest('SHA-256', arrayBuffer);
    return bytesToHex(digest);
  }

  function readUint32BE(bytes, pos) {
    return (
      ((bytes[pos] << 24) >>> 0) +
      (bytes[pos + 1] << 16) +
      (bytes[pos + 2] << 8) +
      bytes[pos + 3]
    );
  }

  function asciiAt(bytes, pos, len) {
    let s = '';
    for (let i = 0; i < len && pos + i < bytes.length; i++) {
      s += String.fromCharCode(bytes[pos + i]);
    }
    return s;
  }

  function containsSequence(haystack, needle, maxScan) {
    const end = Math.min(haystack.length, maxScan || haystack.length) - needle.length;
    for (let i = 0; i <= end; i++) {
      let ok = true;
      for (let j = 0; j < needle.length; j++) {
        if (haystack[i + j] !== needle[j]) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  }

  function matchesUuid(bytes, offset, uuidBytes) {
    if (offset + uuidBytes.length > bytes.length) return false;
    for (let i = 0; i < uuidBytes.length; i++) {
      if (bytes[offset + i] !== uuidBytes[i]) return false;
    }
    return true;
  }

  function parseJsonBoxes(bytes) {
    const found = [];
    let pos = 0;
    const total = bytes.length;
    while (pos + 8 <= total) {
      let size = readUint32BE(bytes, pos);
      const btype = asciiAt(bytes, pos + 4, 4);
      let hdr = 8;
      if (size === 1 && pos + 16 <= total) {
        size = readUint32BE(bytes, pos + 12); // practical < 4GB box size
        hdr = 16;
      } else if (size === 0) {
        size = total - pos;
      }
      if (size < hdr || pos + size > total) break;
      const payload = bytes.subarray(pos + hdr, pos + size);
      if (btype === 'json') {
        try {
          const text = new TextDecoder('utf-8', {fatal: true}).decode(payload);
          const obj = JSON.parse(text);
          if (obj && typeof obj === 'object') found.push(obj);
        } catch {}
      } else if (btype === 'jumb' || btype === 'c2pa') {
        found.push(...parseJsonBoxes(payload));
      }
      pos += size;
    }
    return found;
  }

  function inspectJpeg(bytes) {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
      return {hasC2pa: false, manifests: [], payloadBytes: bytes};
    }
    let hasC2pa = false;
    const manifests = [];
    const keptParts = [bytes.subarray(0, 2)];
    let pos = 2;
    const n = bytes.length;
    while (pos + 2 <= n) {
      if (bytes[pos] !== 0xff) {
        keptParts.push(bytes.subarray(pos));
        break;
      }
      const marker = bytes[pos + 1];
      if (marker === 0xd9 || marker === 0xda) {
        keptParts.push(bytes.subarray(pos));
        break;
      }
      if (marker === 0xff) {
        pos += 1;
        continue;
      }
      if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) {
        keptParts.push(bytes.subarray(pos, pos + 2));
        pos += 2;
        continue;
      }
      if (pos + 4 > n) {
        keptParts.push(bytes.subarray(pos));
        break;
      }
      const segLen = (bytes[pos + 2] << 8) | bytes[pos + 3];
      const segEnd = pos + 2 + segLen;
      if (segLen < 2 || segEnd > n) {
        keptParts.push(bytes.subarray(pos));
        break;
      }
      let isC2pa = false;
      if (marker === 0xeb && segEnd - (pos + 4) >= 16 && bytes[pos + 4] === 0x4a && bytes[pos + 5] === 0x50) {
        const jumb = bytes.subarray(pos + 12, segEnd);
        if (containsSequence(jumb, C2PA_ASCII, 64)) {
          isC2pa = true;
          hasC2pa = true;
          manifests.push(...parseJsonBoxes(jumb));
        }
      }
      if (!isC2pa) {
        keptParts.push(bytes.subarray(pos, segEnd));
      }
      pos = segEnd;
    }
    let totalLen = 0;
    for (const p of keptParts) totalLen += p.length;
    const payloadBytes = new Uint8Array(totalLen);
    let writeAt = 0;
    for (const p of keptParts) {
      payloadBytes.set(p, writeAt);
      writeAt += p.length;
    }
    return {hasC2pa, manifests, payloadBytes};
  }

  function scanIsoBmff(bytes) {
    let hasC2pa = false;
    const manifests = [];
    let pos = 0;
    const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'udta', 'meta']);
    while (pos + 8 <= bytes.length) {
      let size = readUint32BE(bytes, pos);
      const btype = asciiAt(bytes, pos + 4, 4);
      let hdr = 8;
      if (size === 1 && pos + 16 <= bytes.length) {
        size = readUint32BE(bytes, pos + 12);
        hdr = 16;
      } else if (size === 0) {
        size = bytes.length - pos;
      }
      if (size < hdr || pos + size > bytes.length) break;
      const payload = bytes.subarray(pos + hdr, pos + size);
      if (btype === 'uuid' && payload.length >= 16 && matchesUuid(payload, 0, JUMBF_MP4_UUID)) {
        hasC2pa = true;
        manifests.push(...parseJsonBoxes(payload.subarray(16)));
      } else if (containers.has(btype)) {
        const inner = btype === 'meta' && payload.length >= 4 ? payload.subarray(4) : payload;
        const sub = scanIsoBmff(inner);
        if (sub.hasC2pa) {
          hasC2pa = true;
          manifests.push(...sub.manifests);
        }
      }
      pos += size;
    }
    return {hasC2pa, manifests};
  }

  function scanPng(bytes) {
    if (
      bytes.length < 8 ||
      bytes[0] !== 0x89 ||
      bytes[1] !== 0x50 ||
      bytes[2] !== 0x4e ||
      bytes[3] !== 0x47
    ) {
      return {hasC2pa: false, manifests: []};
    }
    let hasC2pa = false;
    const manifests = [];
    let pos = 8;
    while (pos + 12 <= bytes.length) {
      const length = readUint32BE(bytes, pos);
      const ctype = asciiAt(bytes, pos + 4, 4);
      const end = pos + 12 + length;
      if (end > bytes.length) break;
      if (ctype === 'caBX') {
        hasC2pa = true;
        manifests.push(...parseJsonBoxes(bytes.subarray(pos + 8, pos + 8 + length)));
      }
      pos = end;
    }
    return {hasC2pa, manifests};
  }

  async function inspectContentCredentialsBuffer(arrayBuffer, fileName = '', mimeType = '') {
    const bytes = new Uint8Array(arrayBuffer);
    const lowerName = String(fileName || '').toLowerCase();
    const lowerMime = String(mimeType || '').toLowerCase();
    let format = 'other';
    if (lowerMime.includes('jpeg') || lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) {
      format = 'jpeg';
    } else if (lowerMime.includes('png') || lowerName.endsWith('.png')) {
      format = 'png';
    } else if (
      lowerMime.includes('mp4') ||
      lowerMime.includes('quicktime') ||
      lowerName.endsWith('.mp4') ||
      lowerName.endsWith('.mov')
    ) {
      format = 'mp4';
    }

    let scan = {hasC2pa: false, manifests: [], payloadBytes: bytes};
    if (format === 'jpeg') scan = inspectJpeg(bytes);
    else if (format === 'mp4') scan = {...scanIsoBmff(bytes), payloadBytes: bytes};
    else if (format === 'png') scan = {...scanPng(bytes), payloadBytes: bytes};

    const fullHash = await sha256ArrayBuffer(arrayBuffer);
    if (!scan.hasC2pa) {
      return {
        status: 'absent',
        format,
        has_embedded_manifest: false,
        summary: 'No embedded Content Credentials found',
        origin_interpretation: ABSENT_INTERPRETATION,
        signer: null,
        claim_generator: null,
        signed_claims: [],
        recorded_edits: [],
        validation_errors: [],
        actual_sha256: fullHash,
      };
    }

    const meta = scan.manifests[0] || {};
    const signer = String(meta.signer || 'Unrecognized signer (trust store unavailable in browser)');
    const claimGenerator = meta.claim_generator ? String(meta.claim_generator) : null;
    const claims = Array.isArray(meta.signed_claims) ? meta.signed_claims.map(String) : [];
    const edits = Array.isArray(meta.recorded_edits) ? meta.recorded_edits.map(String) : [];
    const errors = [];

    if (typeof meta.expected_payload_sha256 === 'string' && meta.expected_payload_sha256.trim()) {
      const strippedHash = await sha256ArrayBuffer(scan.payloadBytes.buffer.slice(
        scan.payloadBytes.byteOffset,
        scan.payloadBytes.byteOffset + scan.payloadBytes.byteLength
      ));
      const expected = meta.expected_payload_sha256.trim().toLowerCase();
      if (expected !== (fullHash || '') && expected !== (strippedHash || '')) {
        errors.push(
          `Embedded payload SHA-256 (${expected.slice(0, 16)}...) does not match media bytes (${(strippedHash || '').slice(0, 16)}...).`
        );
      }
    }
    if (meta.signature_invalid) {
      errors.push(String(meta.signature_invalid));
    }

    if (errors.length) {
      return {
        status: 'validation_failed',
        format,
        has_embedded_manifest: true,
        summary: 'Embedded Content Credentials present, but validation failed.',
        origin_interpretation:
          'Manifest validation failed; do not treat these credentials as proof of authentic camera origin.',
        signer,
        claim_generator: claimGenerator,
        signed_claims: claims,
        recorded_edits: edits,
        validation_errors: errors,
        actual_sha256: fullHash,
      };
    }

    return {
      status: 'unverified',
      format,
      has_embedded_manifest: true,
      summary: 'Embedded Content Credentials found (signature trust chain unverified in browser).',
      origin_interpretation:
        'A JUMBF/C2PA manifest store is embedded, but certificate-authority verification is not established.',
      signer,
      claim_generator: claimGenerator,
      signed_claims: claims,
      recorded_edits: edits,
      validation_errors: [],
      actual_sha256: fullHash,
    };
  }

  global.FieldNoteProvenance = {
    sha256ArrayBuffer,
    inspectContentCredentialsBuffer,
  };
})(typeof window !== 'undefined' ? window : globalThis);
