-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "vector";

-- CreateTable
CREATE TABLE "Document" (
    "id" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "embedding" vector,

    CONSTRAINT "Document_pkey" PRIMARY KEY ("id")
);
-- (Optional) Create an HNSW index for similarity searches
CREATE INDEX "Document_embedding_hnsw_idx"
ON "Document"
USING hnsw ("embedding" vector_cosine_ops);