import { Resend } from 'resend';
import nodemailer from 'nodemailer';

let cachedResendKey = '';
let cachedResendClient = null;
let cachedSmtpKey = '';
let cachedSmtpTransporter = null;

export const cleanEnv = (value) => {
    if (value === undefined || value === null) return '';
    let str = String(value).trim();
    if (
        (str.startsWith('"') && str.endsWith('"')) ||
        (str.startsWith("'") && str.endsWith("'"))
    ) {
        str = str.slice(1, -1).trim();
    }
    return str;
};

export const resolveEmailConfig = (env = process.env) => {
    const resendApiKey = cleanEnv(env.RESEND_API_KEY);
    const resendFrom = cleanEnv(env.RESEND_FROM || env.EMAIL_FROM) || 'onboarding@resend.dev';
    const smtpHost = cleanEnv(env.SMTP_HOST);
    const rawPort = Number(cleanEnv(env.SMTP_PORT));
    const smtpPort = Number.isFinite(rawPort) && rawPort > 0 ? rawPort : 465;
    const rawSecure = cleanEnv(env.SMTP_SECURE).toLowerCase();
    const smtpSecure = rawSecure === '' ? smtpPort === 465 : rawSecure === 'true' || rawSecure === '1';
    const smtpUser = cleanEnv(env.SMTP_USER);
    const smtpPass = cleanEnv(env.SMTP_PASS);
    const smtpFrom = cleanEnv(env.SMTP_FROM || env.EMAIL_FROM) || smtpUser;
    const storeName = cleanEnv(env.STORE_NAME) || 'Zeedaddy';
    const rawPref = cleanEnv(env.EMAIL_PROVIDER).toLowerCase();
    const providerPreference = rawPref === 'smtp' ? 'smtp' : 'resend';

    return {
        resendApiKey,
        resendFrom,
        smtpHost,
        smtpPort,
        smtpSecure,
        smtpUser,
        smtpPass,
        smtpFrom,
        storeName,
        providerPreference,
    };
};

const formatFromHeader = (storeName, address) => {
    if (!address) return '';
    return address.includes('<') ? address : `${storeName} <${address}>`;
};

const getResendClient = (apiKey) => {
    if (!apiKey) return null;
    if (cachedResendClient && cachedResendKey === apiKey) {
        return cachedResendClient;
    }
    cachedResendClient = new Resend(apiKey);
    cachedResendKey = apiKey;
    return cachedResendClient;
};

const getSmtpTransporter = (cfg) => {
    if (!cfg.smtpHost || !cfg.smtpUser || !cfg.smtpPass) return null;
    const key = `${cfg.smtpHost}:${cfg.smtpPort}:${cfg.smtpSecure}:${cfg.smtpUser}`;
    if (cachedSmtpTransporter && cachedSmtpKey === key) {
        return cachedSmtpTransporter;
    }
    cachedSmtpTransporter = nodemailer.createTransport({
        host: cfg.smtpHost,
        port: cfg.smtpPort,
        secure: cfg.smtpSecure,
        auth: {
            user: cfg.smtpUser,
            pass: cfg.smtpPass,
        },
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 15000,
    });
    cachedSmtpKey = key;
    return cachedSmtpTransporter;
};

const defaultResendSender = async ({ cfg, to, subject, text, html }) => {
    const client = getResendClient(cfg.resendApiKey);
    if (!client) {
        return { success: false, error: 'Resend API key not configured' };
    }
    const { data, error } = await client.emails.send({
        from: formatFromHeader(cfg.storeName, cfg.resendFrom),
        to: Array.isArray(to) ? to : [to],
        subject,
        text: text || `Email from ${cfg.storeName}`,
        html: html || text,
    });
    if (error) {
        return { success: false, error: error.message || JSON.stringify(error) };
    }
    return { success: true, messageId: data?.id };
};

const defaultSmtpSender = async ({ cfg, to, subject, text, html }) => {
    const transporter = getSmtpTransporter(cfg);
    if (!transporter) {
        return { success: false, error: 'SMTP credentials not configured' };
    }
    const info = await transporter.sendMail({
        from: formatFromHeader(cfg.storeName, cfg.smtpFrom),
        to: Array.isArray(to) ? to.join(', ') : to,
        subject,
        text: text || `Email from ${cfg.storeName}`,
        html: html || text,
    });
    return { success: true, messageId: info?.messageId };
};

/**
 * Delivers an email using Resend with automatic fallback to Nodemailer SMTP
 * (or SMTP first if EMAIL_PROVIDER=smtp). Lazy-loads env vars so ESM import
 * hoisting never leaves email clients uninitialized.
 */
export const deliverEmail = async ({
    sendTo,
    subject,
    text = '',
    html,
    env = process.env,
    resendSender = defaultResendSender,
    smtpSender = defaultSmtpSender,
}) => {
    const cfg = resolveEmailConfig(env);
    const hasResend = Boolean(cfg.resendApiKey);
    const hasSmtp = Boolean(cfg.smtpHost && cfg.smtpUser && cfg.smtpPass);

    if (!sendTo) {
        return { success: false, provider: null, error: 'Recipient email address is required' };
    }

    const providers =
        cfg.providerPreference === 'smtp'
            ? [
                  hasSmtp ? { name: 'smtp', send: smtpSender } : null,
                  hasResend ? { name: 'resend', send: resendSender } : null,
              ].filter(Boolean)
            : [
                  hasResend ? { name: 'resend', send: resendSender } : null,
                  hasSmtp ? { name: 'smtp', send: smtpSender } : null,
              ].filter(Boolean);

    if (providers.length === 0) {
        console.error('❌ No email provider configured (set RESEND_API_KEY or SMTP_HOST/SMTP_USER/SMTP_PASS)');
        return { success: false, provider: null, error: 'No email provider configured' };
    }

    const errors = [];
    for (const provider of providers) {
        try {
            const result = await provider.send({ cfg, to: sendTo, subject, text, html });
            if (result?.success) {
                console.log(`✅ Email delivered via ${provider.name} → ${sendTo}${result.messageId ? ` | ID: ${result.messageId}` : ''}`);
                return { success: true, provider: provider.name, messageId: result.messageId };
            }
            const errMsg = result?.error || `${provider.name} returned failure`;
            errors.push(`${provider.name}: ${errMsg}`);
            console.warn(`⚠️ Email provider "${provider.name}" failed for ${sendTo}: ${errMsg}`);
        } catch (err) {
            const errMsg = err?.message || String(err);
            errors.push(`${provider.name}: ${errMsg}`);
            console.warn(`⚠️ Email provider "${provider.name}" threw for ${sendTo}: ${errMsg}`);
        }
    }

    return {
        success: false,
        provider: null,
        error: errors.join(' | ') || 'Failed to deliver email',
    };
};

/**
 * Sends email using configured providers (Resend → SMTP fallback).
 * Returns boolean for backward compatibility.
 */
const sendEmailFun = async ({ sendTo, subject, text = '', html }) => {
    const result = await deliverEmail({ sendTo, subject, text, html });
    if (!result.success) {
        console.error(`❌ Email delivery failed for ${sendTo}: ${result.error}`);
    }
    return Boolean(result.success);
};

export default sendEmailFun;
