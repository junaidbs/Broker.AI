import express, { Request, Response } from 'express';
import axios from 'axios';
import dotenv from 'dotenv';
// Import your existing marketplace handler & DB client
import { handleUserMessage } from './marketplaceBot';

dotenv.config();

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;

/**
 * 1. Webhook Verification for Meta Cloud API (GET /webhook)
 */
app.get('/webhook', (req: Request, res: Response) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('✅ Webhook verified by Meta.');
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

/**
 * 2. Incoming WhatsApp Message Receiver (POST /webhook)
 */
app.post('/webhook', async (req: Request, res: Response) => {
  console.log("message recieved")
  // Acknowledge receipt immediately to avoid Meta retrying webhook calls
  res.sendStatus(200);

  const body = req.body;

  // Verify this is a WhatsApp API payload
  if (body.object !== 'whatsapp_business_account') return;

  const entry = body.entry?.[0];
  const changes = entry?.changes?.[0];
  const value = changes?.value;
  const message = value?.messages?.[0];

  // Only process text messages (ignore delivery/read receipts)
  if (!message || message.type !== 'text') return;

  const userPhoneNumber = message.from; // e.g. "919876543210"
  const userText = message.text.body;

  console.log(`📩 Incoming message from ${userPhoneNumber}: "${userText}"`);

  try {
    // 3. Map WhatsApp phone number to userId & sessionId in your DB
    const userId = userPhoneNumber;
    const sessionId = `wa_${userPhoneNumber}`;

    // Pass the message into your AI marketplace engine
    const botReply = await handleUserMessage(userId, sessionId, userText);

    // 4. Send response back to the user on WhatsApp
    await sendWhatsAppMessage(userPhoneNumber, botReply);
  } catch (error) {
    console.error('❌ Error handling WhatsApp message:', error);
    await sendWhatsAppMessage(userPhoneNumber, '🤖 Sorry, something went wrong while processing your request.');
  }
});

/**
 * 5. Outbound Helper: Send WhatsApp Text Message via Meta Graph API
 */
async function sendWhatsAppMessage(to: string, text: string) {
  try {
    await axios.post(
      `https://graph.facebook.com/v20.0/${PHONE_NUMBER_ID}/messages`,
      {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: to,
        type: 'text',
        text: { body: text },
      },
      {
        headers: {
          Authorization: `Bearer ${WHATSAPP_TOKEN}`,
          'Content-Type': 'application/json',
        },
      }
    );
  } catch (error: any) {
    console.error('❌ Failed to send WhatsApp message:', error.response?.data || error.message);
  }
}

/**
 * 1. Webhook Verification for Meta Cloud API (GET /webhook)
 */
app.get('/welcome', (req: Request, res: Response) => {
  console.log("connected")
});
app.listen(PORT, () => {
  console.log(`🚀 WhatsApp Webhook server running on port ${PORT}`);
});