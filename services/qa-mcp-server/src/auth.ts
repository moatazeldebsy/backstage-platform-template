import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

// Hashed first: timingSafeEqual needs equal lengths.
const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Lets /mcp through only with the secret the AI Gateway adds. Read on each
 * call; with no secret configured every call is refused.
 */
export function requireGateway(req: Request, res: Response, next: NextFunction): void {
  const secret = process.env.MCP_GATEWAY_TOKEN;
  if (!secret) {
    res.status(503).json({ error: 'MCP_GATEWAY_TOKEN is not configured' });
    return;
  }
  const token = /^bearer +(.+)$/i.exec(req.get('authorization') ?? '')?.[1];
  if (!token || !timingSafeEqual(digest(token), digest(secret))) {
    res.status(401).json({ error: 'Unauthorized: call this server through the AI Gateway' });
    return;
  }
  next();
}
