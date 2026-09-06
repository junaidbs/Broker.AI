import { ToolContext } from '../types';

export async function getNormalizedMarketplaceConstraints(ctx: ToolContext) {
  const rules: any[] = await ctx.prisma.$queryRaw`
    SELECT t."name" AS "productType", r."attributeKey", r."dataType"
    FROM "ProductAttributeRule" r
    JOIN "ProductType" t ON r."productTypeId" = t."id";
  `;

  const allowedSchema: Record<string, string[]> = {};
  rules.forEach(rule => {
    if (!allowedSchema[rule.productType]) {
      allowedSchema[rule.productType] = [];
    }
    allowedSchema[rule.productType].push(`${rule.attributeKey} (${rule.dataType})`);
  });

  return {
    validTypesList: Object.keys(allowedSchema),
    allowedAttributesContext: JSON.stringify(allowedSchema)
  };
}
