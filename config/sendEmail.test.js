import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveEmailConfig, deliverEmail } from './sendEmail.js';

test('resolveEmailConfig strips surrounding quotes and parses SMTP port/secure', () => {
  const cfg = resolveEmailConfig({
    RESEND_API_KEY: '"re_test_key"',
    RESEND_FROM: "'noreply@zeedaddy.in'",
    SMTP_HOST: '"smtp.gmail.com"',
    SMTP_PORT: '"465"',
    SMTP_SECURE: '"true"',
    SMTP_USER: '"sender@gmail.com"',
    SMTP_PASS: '"app pass"',
    STORE_NAME: '"Zeedaddy"',
  });

  assert.equal(cfg.resendApiKey, 're_test_key');
  assert.equal(cfg.resendFrom, 'noreply@zeedaddy.in');
  assert.equal(cfg.smtpHost, 'smtp.gmail.com');
  assert.equal(cfg.smtpPort, 465);
  assert.equal(cfg.smtpSecure, true);
  assert.equal(cfg.smtpUser, 'sender@gmail.com');
  assert.equal(cfg.smtpPass, 'app pass');
  assert.equal(cfg.storeName, 'Zeedaddy');
  assert.equal(cfg.providerPreference, 'resend');
});

test('deliverEmail succeeds via Resend without calling SMTP', async () => {
  let smtpCalled = false;
  const res = await deliverEmail({
    sendTo: 'user@example.com',
    subject: 'OTP',
    text: '123456',
    env: {
      RESEND_API_KEY: 're_key',
      SMTP_HOST: 'smtp.gmail.com',
      SMTP_USER: 'u@gmail.com',
      SMTP_PASS: 'pw',
    },
    resendSender: async () => ({ success: true, messageId: 'rs_123' }),
    smtpSender: async () => {
      smtpCalled = true;
      return { success: true, messageId: 'smtp_1' };
    },
  });

  assert.equal(res.success, true);
  assert.equal(res.provider, 'resend');
  assert.equal(res.messageId, 'rs_123');
  assert.equal(smtpCalled, false);
});

test('deliverEmail automatically falls back to SMTP when Resend fails', async () => {
  const res = await deliverEmail({
    sendTo: 'user@example.com',
    subject: 'OTP',
    text: '123456',
    env: {
      RESEND_API_KEY: 're_key',
      SMTP_HOST: 'smtp.gmail.com',
      SMTP_USER: 'u@gmail.com',
      SMTP_PASS: 'pw',
    },
    resendSender: async () => ({ success: false, error: 'Domain not verified' }),
    smtpSender: async () => ({ success: true, messageId: 'smtp_456' }),
  });

  assert.equal(res.success, true);
  assert.equal(res.provider, 'smtp');
  assert.equal(res.messageId, 'smtp_456');
});

test('deliverEmail falls back to SMTP when Resend throws', async () => {
  const res = await deliverEmail({
    sendTo: 'user@example.com',
    subject: 'OTP',
    text: '123456',
    env: {
      RESEND_API_KEY: 're_key',
      SMTP_HOST: 'smtp.gmail.com',
      SMTP_USER: 'u@gmail.com',
      SMTP_PASS: 'pw',
    },
    resendSender: async () => {
      throw new Error('Network error');
    },
    smtpSender: async () => ({ success: true, messageId: 'smtp_789' }),
  });

  assert.equal(res.success, true);
  assert.equal(res.provider, 'smtp');
});

test('deliverEmail uses SMTP directly when RESEND_API_KEY is absent', async () => {
  const res = await deliverEmail({
    sendTo: 'user@example.com',
    subject: 'OTP',
    text: '123456',
    env: {
      SMTP_HOST: 'smtp.gmail.com',
      SMTP_USER: 'u@gmail.com',
      SMTP_PASS: 'pw',
    },
    resendSender: async () => {
      throw new Error('Should not be called');
    },
    smtpSender: async () => ({ success: true, messageId: 'smtp_only' }),
  });

  assert.equal(res.success, true);
  assert.equal(res.provider, 'smtp');
});

test('deliverEmail returns failure when no provider configured or both fail', async () => {
  const noCfg = await deliverEmail({
    sendTo: 'user@example.com',
    subject: 'OTP',
    text: '123456',
    env: {},
  });
  assert.equal(noCfg.success, false);

  const bothFail = await deliverEmail({
    sendTo: 'user@example.com',
    subject: 'OTP',
    text: '123456',
    env: {
      RESEND_API_KEY: 're_key',
      SMTP_HOST: 'smtp.gmail.com',
      SMTP_USER: 'u@gmail.com',
      SMTP_PASS: 'pw',
    },
    resendSender: async () => ({ success: false, error: 'Resend err' }),
    smtpSender: async () => ({ success: false, error: 'SMTP err' }),
  });
  assert.equal(bothFail.success, false);
  assert.match(bothFail.error, /Resend err/);
  assert.match(bothFail.error, /SMTP err/);
});
