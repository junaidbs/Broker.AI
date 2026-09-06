export type ToolContext = {
  prisma: any;
  ollama: any;
};

export type ProcessResult = { message: string; productId?: string };
export type SearchResult = { message: string; foundProductId?: string };
export type EditResult = { message: string; newLastInteractedProductId?: string | null };
export type GenericResult = { message: string };
