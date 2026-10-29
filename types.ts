export interface BotMessage {
  text?: string;       // The text to send
  imagePath?: string;  // The local file path to the image
}

// Every function will now return: Promise<BotMessage[]>