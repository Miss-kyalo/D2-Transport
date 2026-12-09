const crypto = require('crypto');
const nodemailer = require('nodemailer');

const OTP_EXPIRY_MINUTES = Number(process.env.OTP_EXPIRY_MINUTES || 10);
const OTP_MAX_ATTEMPTS = Number(process.env.OTP_MAX_ATTEMPTS || 5);
const OTP_PEPPER = process.env.OTP_HMAC_SECRET || process.env.JWT_SECRET;

const mailTransporter = process.env.SMTP_HOST
    ? nodemailer.createTransport({
          host: process.env.SMTP_HOST,
          port: Number(process.env.SMTP_PORT || 465),
          secure: process.env.SMTP_SECURE !== 'false',
          auth: {
              user: process.env.SMTP_USER,
              pass: process.env.SMTP_PASS,
          },
      })
    : null;

function generateOtpCode() {
    return String(crypto.randomInt(100000, 999999));
}

function hashOtpCode(code, challengeSalt) {
    return crypto
        .createHmac('sha256', OTP_PEPPER)
        .update(`${challengeSalt}:${String(code).trim()}`)
        .digest('hex');
}

function timingSafeCompareHex(a, b) {
    const bufA = Buffer.from(String(a), 'hex');
    const bufB = Buffer.from(String(b), 'hex');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeKenyanPhone(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.startsWith('254') && digits.length === 12) return `+${digits}`;
    if (digits.startsWith('0') && digits.length === 10) return `+254${digits.slice(1)}`;
    return phone ? `+${digits}` : null;
}

function maskDestination(channel, destination) {
    if (!destination) return '';
    if (channel === 'EMAIL') {
        const [user, domain] = destination.split('@');
        if (!domain) return '***';
        return `${user.slice(0, 2)}***@${domain}`;
    }
    return `${destination.slice(0, 6)}****${destination.slice(-2)}`;
}

async function sendEmailOtp(email, code, username) {
    if (!mailTransporter) {
        if (process.env.NODE_ENV !== 'production') {
            console.log(`[DEV-OTP][EMAIL] To=${email} User=${username} Code=${code}`);
            return;
        }
        throw new Error('SMTP transport is not configured.');
    }

    await mailTransporter.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: email,
        subject: 'Your Verification Code (Expires in 10 mins)',
        text: `Hello ${username},\n\nYour one-time verification code is: ${code}\nIt expires in ${OTP_EXPIRY_MINUTES} minutes. Do not share this code with anyone.`,
    });
}

async function sendSmsOtp(phoneNumber, code) {
    const formatted = normalizeKenyanPhone(phoneNumber);
    if (!formatted) throw new Error('Valid phone number is required for SMS 2FA.');

    if (!process.env.AT_API_KEY || !process.env.AT_USERNAME) {
        if (process.env.NODE_ENV !== 'production') {
            console.log(`[DEV-OTP][SMS] To=${formatted} Code=${code}`);
            return;
        }
        throw new Error('SMS gateway credentials are not configured.');
    }

    const baseUrl =
        process.env.NODE_ENV === 'production'
            ? 'https://api.africastalking.com/version1/messaging'
            : 'https://api.sandbox.africastalking.com/version1/messaging';

    const params = new URLSearchParams({
        username: process.env.AT_USERNAME,
        to: formatted,
        message: `Your security verification code is ${code}. Valid for ${OTP_EXPIRY_MINUTES} mins. Do not share.`,
    });
    if (process.env.AT_SENDER_ID) {
        params.set('from', process.env.AT_SENDER_ID);
    }

    const response = await fetch(baseUrl, {
        method: 'POST',
        headers: {
            apiKey: process.env.AT_API_KEY,
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
        },
        body: params.toString(),
    });

    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`SMS dispatch failed (${response.status}): ${errText}`);
    }
}

async function createAndDispatchOtp(client, { tenantId, user, preferredChannel, ipAddress, userAgent }) {
    const channel = preferredChannel || user.two_factor_channel || 'EMAIL';
    const destination =
        channel === 'SMS' ? normalizeKenyanPhone(user.phone_number) : user.email;

    if (!destination) {
        throw new Error(`No ${channel === 'SMS' ? 'phone number' : 'email address'} registered on this account.`);
    }

    // Invalidate any previous unconsumed challenges for this user
    await client.query(
        `UPDATE auth_otp_challenges
         SET consumed_at = NOW()
         WHERE tenant_id = $1 AND user_id = $2 AND purpose = 'LOGIN_2FA' AND consumed_at IS NULL`,
        [tenantId, user.id]
    );

    const code = generateOtpCode();
    const salt = `${tenantId}:${user.id}`;
    const codeHash = hashOtpCode(code, salt);

    const inserted = await client.query(
        `INSERT INTO auth_otp_challenges
         (tenant_id, user_id, channel, destination, code_hash, purpose, max_attempts, expires_at, ip_address, user_agent)
         VALUES ($1, $2, $3, $4, $5, 'LOGIN_2FA', $6, NOW() + ($7 || ' minutes')::interval, $8, $9)
         RETURNING id, channel, expires_at`,
        [tenantId, user.id, channel, destination, codeHash, OTP_MAX_ATTEMPTS, String(OTP_EXPIRY_MINUTES), ipAddress || null, userAgent || null]
    );

    if (channel === 'SMS') {
        await sendSmsOtp(destination, code);
    } else {
        await sendEmailOtp(destination, code, user.username);
    }

    return {
        challenge_id: inserted.rows[0].id,
        channel,
        masked_destination: maskDestination(channel, destination),
        expires_at: inserted.rows[0].expires_at,
    };
}

module.exports = {
    createAndDispatchOtp,
    hashOtpCode,
    timingSafeCompareHex,
};