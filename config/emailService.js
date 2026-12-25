import { deliverEmail } from './sendEmail.js';

/**
 * Sends email using lazy-initialized Resend with automatic Nodemailer SMTP fallback.
 */
async function sendEmail(to, subject, text = '', html) {
  const result = await deliverEmail({ sendTo: to, subject, text, html });
  if (!result.success) {
    return { success: false, error: result.error || 'Failed to send email' };
  }
  return { success: true, messageId: result.messageId, provider: result.provider };
}

export { sendEmail };
