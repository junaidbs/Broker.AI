import express, { Request, Response } from 'express';
import axios from 'axios';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import FormData from 'form-data'; // <-- ADDED THIS IMPORT
import { handleUserMessage } from './marketplaceBot';
import { BotMessage } from './types';

dotenv.config();

// Add to the VERY TOP of server-tg.ts
process.on('beforeExit', (code) => {
  console.log('⚠ Process beforeExit triggered with code:', code);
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

// Setup Uploads Directory
const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// In-memory buffer for grouped album photos
const albumBuffer = new Map<string, any[]>();
const albumTimeouts = new Map<string, NodeJS.Timeout>();

/**
 * Helper to download Telegram image locally using Axios
 */
async function downloadTelegramImage(fileId: string): Promise<string> {
  // 1. Get file path from Telegram
  const fileRes = await axios.get(`${TELEGRAM_API}/getFile?file_id=${fileId}`);
  const tgFilePath = fileRes.data.result.file_path;
  
  // 2. Download the binary file
  const downloadUrl = `https://api.telegram.org/file/bot${TELEGRAM_TOKEN}/${tgFilePath}`;
  const imageRes = await axios.get(downloadUrl, { responseType: 'arraybuffer' });
  
  // 3. Save locally
  const extension = path.extname(tgFilePath) || '.jpg';
  const localFileName = `${fileId}${extension}`;
  const localFilePath = path.join(UPLOADS_DIR, localFileName);

  fs.writeFileSync(localFilePath, imageRes.data);

  return localFilePath;
}

/**
 * Process the payload, download files if needed, and map to a unified format
 */
async function processAndReply(userId: string, chatId: number, payload: any) {
  try {
    let userChat = '';
    let images: string[] = [];

    if (payload.type === 'text') {
      userChat = payload.text || '';
      
    } else if (payload.type === 'image') {
      userChat = payload.caption || '';
      const localPath = await downloadTelegramImage(payload.fileId);
      images = [localPath]; // Always an array
      
    } else if (payload.type === 'album') {
      // In albums, the caption is usually only attached to one of the images
      userChat = payload.images.find((img: any) => img.caption)?.caption || '';
      
      const downloadPromises = payload.images.map((img: any) => downloadTelegramImage(img.fileId));
      images = await Promise.all(downloadPromises); // Array of downloaded paths
    }

    const unifiedPayload = {
      userChat,
      images
    };

    // Pass the clean, unified payload to the marketplace bot
    const botReply: BotMessage[] = await handleUserMessage(userId, unifiedPayload);

    // Send response back to Telegram
    await sendTelegramMessage(chatId, botReply);
  } catch (error) {
    console.error('❌ Error handling Telegram message:', error);
    await sendTelegramMessage(chatId, [{ text: '🤖 Sorry, something went wrong processing your request.' } ]);
  }
}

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

  if (!update.message) return;

  const hasText = !!update.message.text;
  const hasPhoto = !!update.message.photo && update.message.photo.length > 0;

  // Verify message has either text or photo
  if (!hasText && !hasPhoto) {
    return;
  }

  const chatId = update.message.chat.id;
  const userId = String(update.message.from.id);
  const mediaGroupId = update.message.media_group_id; 

  let messagePayload: any;

  // Structure the initial payload
  if (hasPhoto) {
    const photos = update.message.photo;
    const highestResPhoto = photos[photos.length - 1]; // get best quality
    const caption = update.message.caption || '';
    
    console.log(`📩 Incoming Telegram image from ${userId} - fileId: ${highestResPhoto.file_id}`);
    
    messagePayload = {
      type: 'image',
      fileId: highestResPhoto.file_id,
      caption: caption
    };
  } else {
    console.log(`📩 Incoming Telegram text from ${userId}: "${update.message.text}"`);
    
    messagePayload = {
      type: 'text',
      text: update.message.text
    };
  }

  // Handle Albums (Multiple Photos)
  if (mediaGroupId) {
    if (!albumBuffer.has(mediaGroupId)) {
      albumBuffer.set(mediaGroupId, []);
    }
    albumBuffer.get(mediaGroupId)!.push(messagePayload);

    if (albumTimeouts.has(mediaGroupId)) {
      clearTimeout(albumTimeouts.get(mediaGroupId)!);
    }

    const timeout = setTimeout(async () => {
      const albumPhotos = albumBuffer.get(mediaGroupId);
      
      // Clean up maps
      albumBuffer.delete(mediaGroupId);
      albumTimeouts.delete(mediaGroupId);

      const batchPayload = {
        type: 'album',
        images: albumPhotos
      };

      console.log(`📩 Processing album from ${userId} with ${albumPhotos?.length} images`);
      await processAndReply(userId, chatId, batchPayload);

    }, 2500); // 2.5 second debounce timer

    albumTimeouts.set(mediaGroupId, timeout);
    return; 
  }

  // Handle Single Messages (Text or Single Image)
  await processAndReply(userId, chatId, messagePayload);
});

async function sendTelegramMessage(chatId: number | string, messages: BotMessage[]) {
  try {
    for (const msg of messages) {
      let textSentAsCaption = false;

      // 1. Send Image (if it exists)
      if (msg.imagePath && fs.existsSync(msg.imagePath)) {
        const form = new FormData();
        form.append('chat_id', String(chatId)); 
        form.append('photo', fs.createReadStream(msg.imagePath));
        
        // ✨ THE MAGIC: Club the text as a caption if it's short enough!
        if (msg.text && msg.text.length <= 1024) {
          form.append('caption', msg.text);
          form.append('parse_mode', 'HTML');
          textSentAsCaption = true; // Mark that we've already sent the text
        }
        
        await axios.post(`${TELEGRAM_API}/sendPhoto`, form, { headers: form.getHeaders() });
      }

      // 2. Send Text (if it exists AND wasn't already sent as a caption)
      if (msg.text && !textSentAsCaption) {
        await axios.post(`${TELEGRAM_API}/sendMessage`, { 
          chat_id: chatId, 
          text: msg.text, 
          parse_mode: 'HTML' 
        });
      }
      
      // Add a tiny 200ms delay here so messages arrive strictly in order
      await new Promise(res => setTimeout(res, 200)); 
    }
  } catch (error: any) {
    console.error('❌ Failed to send Telegram message:', error.response?.data || error.message);
  }
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Telegram Webhook server running on port ${PORT}`);
});