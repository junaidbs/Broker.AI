import ollama, {Ollama} from 'ollama';
import { GoogleGenAI } from '@google/genai';

export type LLMProvider = 'gemini' | 'ollama'|'ollama_remote';

export interface GenerateOptions {
  systemPrompt?: string;
  temperature?: number;
  jsonMode?: boolean;
}

export interface LLMService {
  provider: LLMProvider;
  generateText(prompt: string, options?: GenerateOptions): Promise<string>;
  embedText(text: string): Promise<number[]>;
}
class GeminiService implements LLMService {
  provider: LLMProvider = 'gemini';
  private client = new GoogleGenAI();
  private textModel = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  private embedModel = process.env.GEMINI_EMBED_MODEL || 'gemini-embedding-2';

  async generateText(prompt: string, options?: GenerateOptions): Promise<string> {
    const response = await this.client.models.generateContent({
      model: this.textModel,
      contents: prompt,
      config: {
        systemInstruction: options?.systemPrompt,
        temperature: options?.temperature,
        responseMimeType: options?.jsonMode ? 'application/json' : undefined,
      },
    });
    return response.text?.trim() || '';
  }

  async embedText(text: string): Promise<number[]> {
    const response = await this.client.models.embedContent({
      model: this.embedModel,
      contents: text,
      // Optional: Set to 768 if your database schema uses vector(768)
      config: {
        outputDimensionality: 1024,
      },
    });

    // In @google/genai, the response field is plural: `embeddings`
    const values = response.embeddings?.[0]?.values;
    if (!values || values.length === 0) {
      throw new Error(`Embedding generation returned an empty vector for model: ${this.embedModel}`);
    }

    return values;
  }
}

// 2. Dedicated Ollama Implementation
class OllamaService implements LLMService {
  provider: LLMProvider = 'ollama';
  private textModel = process.env.OLLAMA_MODEL || 'llama3.2';
  private embedModel = process.env.OLLAMA_EMBED_MODEL || 'mxbai-embed-large';

  async generateText(prompt: string, options?: GenerateOptions): Promise<string> {
    const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
    if (options?.systemPrompt) {
      messages.push({ role: 'system', content: options.systemPrompt });
    }
    messages.push({ role: 'user', content: prompt });

    const response =  await ollama.chat({
      model: this.textModel,
      messages,
      format: options?.jsonMode ? 'json' : undefined,
      options: { temperature: options?.temperature },
    });

    return response.message.content.trim();
  }

  async embedText(text: string): Promise<number[]> {
    const response = await ollama.embeddings({
      model: this.embedModel,
      prompt: text,
    });
    return response.embedding;
  }
}


// 2. Dedicated Ollama Implementation
class OllamaRemoteService implements LLMService {
  provider: LLMProvider = 'ollama';
  private client: Ollama;
  private textModel: string;
  private embedModel: string;

  constructor(
    baseUrl: string = process.env.OLLAMA_BASE_URL || 'http://192.168.1.7:11434',
    textModel: string = process.env.OLLAMA_MODEL || 'qwen2.5:3b',
    embedModel: string = process.env.OLLAMA_EMBED_MODEL || 'mxbai-embed-large'
  ) {
    this.client = new Ollama({ host: baseUrl });
    this.textModel = textModel;
    this.embedModel = embedModel;
  }

  async generateText(prompt: string, options?: GenerateOptions): Promise<string> {
    const messages: Array<{ role: 'system' | 'user'; content: string }> = [];

    if (options?.systemPrompt) {
      messages.push({ role: 'system', content: options.systemPrompt });
    }
    messages.push({ role: 'user', content: prompt });

    const response = await this.client.chat({
      model: this.textModel,
      messages,
      format: options?.jsonMode ? 'json' : undefined,
      options: {
        temperature: options?.temperature
      },
    });

    return response.message.content.trim();
  }

  async embedText(text: string): Promise<number[]> {
    const response = await this.client.embeddings({
      model: this.embedModel,
      prompt: text,
    });
    return response.embedding;
  }
}
// 3. Factory with Explicit Switch
export function createLLMClient(
  provider: LLMProvider = (process.env.LLM_PROVIDER as LLMProvider) || 'gemini'
): LLMService {
  switch (provider) {
    case 'gemini':
      return new GeminiService();
    case 'ollama':
      return new OllamaService();
       case 'ollama_remote':
      return new OllamaRemoteService();
    default:
      throw new Error(`Unsupported LLM provider: ${provider}`);
  }
}