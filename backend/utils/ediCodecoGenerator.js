const ISO_SIZE_TYPE_MAP = {
    '20FT': '22G1',
    '40FT': '42G1',
    '40FT_HC': '45G1',
    'REEFER': '45R1'
};

const VALID_MOVEMENT_TYPES = new Set(['GATE_IN', 'GATE_OUT']);

function formatEdifactTimestamp(dateInput = new Date()) {
    const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
    if (Number.isNaN(d.getTime())) {
        throw new Error('Invalid date provided to formatEdifactTimestamp');
    }
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
}

function sanitizeEdifactField(value, { maxLength = 35, pattern = null } = {}) {
    if (value === null || value === undefined) return '';
    // Strip control characters and EDIFACT structural delimiters (+, :, ', ?) to prevent injection
    const cleaned = String(value)
        .replace(/[\r\n\x00-\x1f\x7f]/g, ' ')
        .replace(/[+:'?]/g, '')
        .trim()
        .toUpperCase();
    const bounded = maxLength ? cleaned.slice(0, maxLength) : cleaned;
    if (pattern && bounded && !pattern.test(bounded)) {
        return '';
    }
    return bounded;
}

function generateCodecoMessage({
    movementType, // 'GATE_IN' | 'GATE_OUT'
    container,
    truckPlate = '',
    sealNumber = '',
    eirReference = '',
    depotCode = 'KEATHI01',
    senderId = 'D2TRANSPORT',
    timestampDate = new Date()
} = {}) {
    if (!VALID_MOVEMENT_TYPES.has(movementType)) {
        throw new Error(`Unsupported movementType: ${String(movementType)}`);
    }
    if (!container || typeof container !== 'object') {
        throw new Error('Container object is required');
    }

    const containerNumber = sanitizeEdifactField(container.container_number, {
        maxLength: 17,
        pattern: /^[A-Z0-9]{4,17}$/
    });
    if (!containerNumber) {
        throw new Error('Valid container_number is required');
    }

    const msgRef = `${Date.now()}`;
    const bgmCode = movementType === 'GATE_OUT' ? '36' : '34';
    const eqdAction = movementType === 'GATE_OUT' ? '3' : '2';
    const isoCode = ISO_SIZE_TYPE_MAP[container.container_type] || '42G1';
    const fullEmpty = container.status === 'Allocated' ? '5' : '4'; // 4 = Empty, 5 = Full
    const timestamp = formatEdifactTimestamp(timestampDate);

    const safeSenderId = sanitizeEdifactField(senderId, { maxLength: 35 }) || 'D2TRANSPORT';
    const principalCode = sanitizeEdifactField(container.principal_name, { maxLength: 10 }) || 'LINE';
    const safeDepotCode = sanitizeEdifactField(depotCode, { maxLength: 35 }) || 'KEATHI01';
    const safeEirRef = sanitizeEdifactField(eirReference, { maxLength: 35 }) || msgRef;
    const safeSealNumber = sanitizeEdifactField(sealNumber, { maxLength: 35 });
    const safeTruckPlate = sanitizeEdifactField(truckPlate, { maxLength: 35 }).replace(/\s+/g, '');

    const segments = [
        `UNB+UNOA:2+${safeSenderId}+${principalCode}+${timestamp.slice(2, 8)}:${timestamp.slice(8, 12)}+${msgRef}'`,
        `UNH+${msgRef}+CODECO:D:95B:UN:SMDG16'`,
        `BGM+${bgmCode}+${safeEirRef}+9'`,
        `NAD+MS+${safeSenderId}'`,
        `NAD+MR+${principalCode}'`,
        `EQD+CN+${containerNumber}+${isoCode}:102:5++${eqdAction}+${fullEmpty}'`,
        `DTM+7:${timestamp}:203'`,
        `LOC+165+KEATH:139:6+${safeDepotCode}:TER:ZZZ'`
    ];

    if (safeSealNumber) {
        segments.push(`SEL+${safeSealNumber}+CA'`);
    }
    if (container.condition_status === 'Damaged') {
        segments.push(`DAM+1+DMG'`);
    }
    if (safeTruckPlate) {
        segments.push(`TDT+1++3+++++${safeTruckPlate}:146'`);
    }

    segments.push(`CNT+16:1'`);
    // UNT segment count includes UNH through UNT inclusive
    const unhIndex = segments.findIndex((seg) => seg.startsWith('UNH+'));
    const untSegmentCount = segments.length - unhIndex + 1;
    segments.push(`UNT+${untSegmentCount}+${msgRef}'`);
    segments.push(`UNZ+1+${msgRef}'`);

    return segments.join('\n');
}

module.exports = {
    generateCodecoMessage,
    formatEdifactTimestamp
};