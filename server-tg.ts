import express, { Request, Response } from 'express';
import axios from 'axios';
import dotenv from 'dotenv';
import { handleUserMessage } from './marketplaceBot';

dotenv.config();
// Add to the VERY TOP of server-tg.ts
process.on('beforeExit', (code) => {
  console.log('⚠️ Process beforeExit triggered with code:', code);
  // @ts-ignore
  console.log('Active handles count:', process._getActiveHandles().length);
});
process.on('beforeExit', (code) => {
  console.log('⚠️ Node is exiting because the event loop is empty. Code:', code);
  // @ts-ignore
  const handles = process._getActiveHandles();
  console.log('Remaining handles count:', handles.length);
  console.log('Handles:', handles.map((h: any) => h.constructor?.name || typeof h));
});
process.on('exit', (code) => {
  console.log(`⚠️ Process exited with code ${code}`);
  console.trace('Exit call stack:');
});
const app = express();
app.use(express.json());

const PORT = Number(process.env.PORT) || 3002;
const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_API = `https://api.telegram.org/bot${TELEGRAM_TOKEN}`;

/**
 * Health check endpoint
 */
app.get('/health', (req: Request, res: Response) => {
  res.status(200).send('Telegram webhook server is live');
});

/**
 * Telegram Webhook Handler (POST /webhook)
 */
app.post('/webhook', async (req: Request, res: Response) => {
  // Acknowledge receipt immediately
  res.sendStatus(200);

  const update = req.body;

  // Verify there is a text message in the update
  if (!update.message || !update.message.text) {
    return;
  }

  const chatId = update.message.chat.id;
  const userText = update.message.text;
  const userId = String(update.message.from.id);
  const sessionId = `tg_${userId}`;

  console.log(`📩 Incoming Telegram message from ${userId}: "${userText}"`);

  try {
    // Process message through your marketplace logic
    const botReply = await handleUserMessage(userId,  userText);

    // Send response back to Telegram
    await sendTelegramMessage(chatId, botReply);
  } catch (error) {
    console.error('❌ Error handling Telegram message:', error);
    await sendTelegramMessage(chatId, '🤖 Sorry, something went wrong processing your request.');
  }
});

/**
 * Send text message back to Telegram Chat
 */
async function sendTelegramMessage(chatId: number | string, text: string) {
  try {
    await axios.post(`${TELEGRAM_API}/sendMessage`, {
      chat_id: chatId,
      text: text,
      parse_mode: 'Markdown',
    });
  } catch (error: any) {
    console.error('❌ Failed to send Telegram message:', error.response?.data || error.message);
  }
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Telegram Webhook server running on port ${PORT}`);
});

