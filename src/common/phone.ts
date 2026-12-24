import { ValidateBy } from 'class-validator';

/**
 * Longest-first ITU calling codes used to consistently insert a single space
 * between country code and national number when compact E.164 values arrive
 * (e.g. "+919876543210" -> "+91 9876543210", "+971501234567" -> "+971 501234567").
 */
const DIAL_CODE_PREFIXES = [
  // 4-digit NANP / Caribbean codes
  '1242', '1246', '1264', '1268', '1284', '1340', '1345', '1441', '1473',
  '1649', '1658', '1664', '1670', '1671', '1684', '1721', '1758', '1767',
  '1784', '1787', '1809', '1829', '1849', '1868', '1869', '1876', '1939',
  // 3-digit calling codes
  '211', '212', '213', '216', '218', '220', '221', '222', '223', '224', '225',
  '226', '227', '228', '229', '230', '231', '232', '233', '234', '235', '236',
  '237', '238', '239', '240', '241', '242', '243', '244', '245', '246', '248',
  '249', '250', '251', '252', '253', '254', '255', '256', '257', '258', '260',
  '261', '262', '263', '264', '265', '266', '267', '268', '269', '290', '291',
  '297', '298', '299', '350', '351', '352', '353', '354', '355', '356', '357',
  '358', '359', '370', '371', '372', '373', '374', '375', '376', '377', '378',
  '379', '380', '381', '382', '383', '385', '386', '387', '389', '420', '421',
  '423', '500', '501', '502', '503', '504', '505', '506', '507', '508', '509',
  '590', '591', '592', '593', '594', '595', '596', '597', '598', '599', '670',
  '672', '673', '674', '675', '676', '677', '678', '679', '680', '681', '682',
  '683', '685', '686', '687', '688', '689', '690', '691', '692', '850', '852',
  '853', '855', '856', '880', '886', '960', '961', '962', '963', '964', '965',
  '966', '967', '968', '970', '971', '972', '973', '974', '975', '976', '977',
  '992', '993', '994', '995', '996', '998',
  // 2-digit calling codes
  '20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44',
  '45', '46', '47', '48', '49', '51', '52', '53', '54', '55', '56', '57', '58',
  '60', '61', '62', '63', '64', '65', '66', '81', '82', '84', '86', '90', '91',
  '92', '93', '94', '95', '98',
  // 1-digit calling codes
  '1', '7',
];

/**
 * Matches legacy compact numbers (10-13 digits) or international numbers with a
 * leading "+" (e.g. "+91 9876543210", "+971 501234567", "+1 4155551234", "+919876543210").
 */
export const PHONE_PATTERN = /^(?:\+[1-9]\d{0,3}(?:[ -]?\d){6,14}|\d{10,13})$/;

/** Business display phone as printed on receipts, e.g. "(+91) 96457 84580" or "+971 501234567". */
export const DISPLAY_PHONE_PATTERN =
  /^(?=(?:\D*\d){10,15}\D*$)[0-9+() -]{10,20}$/;

function splitDialCode(digits: string): { dial: string; national: string } | null {
  for (const code of DIAL_CODE_PREFIXES) {
    if (digits.startsWith(code) && digits.length > code.length) {
      return { dial: code, national: digits.slice(code.length) };
    }
  }
  return null;
}

/** Validates member and receipt phone numbers without allowing duplicate country codes. */
export function isValidInternationalPhone(value: string): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 20) return false;
  // Reject duplicate "+" signs (e.g. "+91 +91 9876543210").
  if ((trimmed.match(/\+/g) ?? []).length > 1) return false;
  if (!PHONE_PATTERN.test(trimmed)) return false;

  if (trimmed.startsWith('+')) {
    const digits = trimmed.slice(1).replace(/[ -]/g, '');
    if (!/^[1-9]\d{6,14}$/.test(digits)) return false;
    if (digits.startsWith('91')) {
      return /^91[6-9]\d{9}$/.test(digits);
    }
    return true;
  }

  return /^\d{10,13}$/.test(trimmed);
}

/**
 * Formats a validated phone number into consistent international storage format:
 * - India: "+91 9876543210"
 * - UAE: "+971 501234567"
 * - USA: "+1 4155551234"
 * Never prepends "+91" to values that already contain an international dialing code.
 */
export function normalizeInternationalPhone(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';

  if (trimmed.startsWith('+')) {
    const digits = trimmed.slice(1).replace(/[ -]/g, '');
    // Guard against accidentally submitted "+91 919876543210".
    if (digits.startsWith('9191') && /^9191[6-9]\d{9}$/.test(digits)) {
      return `+91 ${digits.slice(4)}`;
    }
    const split = splitDialCode(digits);
    if (split) return `+${split.dial} ${split.national}`;
    return `+${digits}`;
  }

  // Legacy Indian mobile numbers without "+".
  if (/^[6-9]\d{9}$/.test(trimmed)) return `+91 ${trimmed}`;
  if (/^0[6-9]\d{9}$/.test(trimmed)) return `+91 ${trimmed.slice(1)}`;
  if (/^91[6-9]\d{9}$/.test(trimmed)) return `+91 ${trimmed.slice(2)}`;

  // Other legacy numeric strings kept intact without blindly assuming India.
  return trimmed;
}

export const DUPLICATE_WHATSAPP_MESSAGE =
  'This WhatsApp number is already registered with another member.';

/** Compact international format for comparisons (e.g. "+91 9876543210" -> "+919876543210"). */
export function compactInternationalPhone(raw: string): string {
  return normalizeInternationalPhone(raw).replace(/[ -]/g, '');
}

/**
 * Returns storage variants covering both normalized international and legacy
 * compact/local representations so duplicate detection matches existing records.
 */
export function phoneLookupVariants(raw: string): string[] {
  const normalized = normalizeInternationalPhone(raw);
  const compact = compactInternationalPhone(raw);
  const variants = new Set<string>([raw.trim(), normalized, compact]);
  if (compact.startsWith('+91') && /^\+91[6-9]\d{9}$/.test(compact)) {
    const national = compact.slice(3);
    variants.add(national);
    variants.add(`91${national}`);
    variants.add(`0${national}`);
  }
  return [...variants].filter(Boolean);
}

/** Class-validator decorator for member and receipt phone numbers. */
export const IsInternationalPhone = (message = 'Please enter a valid mobile number.') =>
  ValidateBy({
    name: 'isInternationalPhone',
    validator: {
      validate: (value) =>
        typeof value === 'string' && isValidInternationalPhone(value),
      defaultMessage: () => message,
    },
  });
