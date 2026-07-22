import { logger } from '@librechat/data-schemas';
import type { Request, Response } from 'express';

export interface PatHandlerDependencies {
  createPat: (params: { userId: string; name: string; expiresAt?: Date | null }) => Promise<{
    id: string;
    name: string;
    token: string;
    keyPrefix: string;
    createdAt: Date;
    expiresAt?: Date;
  }>;
  listPats: (userId: string) => Promise<
    Array<{
      id: string;
      name: string;
      keyPrefix: string;
      lastUsedAt?: Date;
      expiresAt?: Date;
      createdAt: Date;
    }>
  >;
  deletePat: (patId: string, userId: string) => Promise<boolean>;
}

interface AuthenticatedRequest extends Request {
  user?: { id: string };
  authStrategy?: string;
  patId?: string;
}

const paramString = (value: string | string[] | undefined): string =>
  Array.isArray(value) ? (value[0] ?? '') : (value ?? '');

export function createPatHandlers(deps: PatHandlerDependencies): {
  createPat: (req: AuthenticatedRequest, res: Response) => Promise<Response | undefined>;
  listPats: (req: AuthenticatedRequest, res: Response) => Promise<void>;
  deleteCurrentPat: (req: AuthenticatedRequest, res: Response) => Promise<Response | undefined>;
  deletePat: (req: AuthenticatedRequest, res: Response) => Promise<Response | undefined>;
} {
  async function createPat(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<Response | undefined> {
    try {
      if (req.authStrategy === 'pat') {
        return res.status(403).json({
          error: 'Personal access tokens cannot mint new personal access tokens',
        });
      }

      const { name, expiresAt } = req.body;

      if (!name || typeof name !== 'string' || name.trim() === '') {
        return res.status(400).json({ error: 'Token name is required' });
      }

      let expiry: Date | null = null;
      if (expiresAt != null) {
        const parsed = new Date(expiresAt);
        if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
          return res.status(400).json({ error: 'expiresAt must be a valid future date' });
        }
        expiry = parsed;
      }

      const result = await deps.createPat({
        userId: req.user?.id || '',
        name: name.trim(),
        expiresAt: expiry,
      });

      res.status(201).json({
        id: result.id,
        name: result.name,
        token: result.token,
        keyPrefix: result.keyPrefix,
        createdAt: result.createdAt,
        expiresAt: result.expiresAt,
      });
    } catch (error) {
      logger.error('[createPat] Error creating personal access token:', error);
      res.status(500).json({ error: 'Failed to create personal access token' });
    }
  }

  async function listPats(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const tokens = await deps.listPats(req.user?.id || '');
      res.status(200).json({ tokens });
    } catch (error) {
      logger.error('[listPats] Error listing personal access tokens:', error);
      res.status(500).json({ error: 'Failed to list personal access tokens' });
    }
  }

  async function deleteCurrentPat(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<Response | undefined> {
    try {
      if (!req.patId) {
        return res.status(400).json({
          error: 'This endpoint requires personal access token authentication',
        });
      }

      const deleted = await deps.deletePat(req.patId, req.user?.id || '');
      if (!deleted) {
        return res.status(404).json({ error: 'Personal access token not found' });
      }

      res.status(204).send();
    } catch (error) {
      logger.error('[deleteCurrentPat] Error revoking personal access token:', error);
      res.status(500).json({ error: 'Failed to revoke personal access token' });
    }
  }

  async function deletePat(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<Response | undefined> {
    try {
      const deleted = await deps.deletePat(paramString(req.params.id), req.user?.id || '');
      if (!deleted) {
        return res.status(404).json({ error: 'Personal access token not found' });
      }

      res.status(204).send();
    } catch (error) {
      logger.error('[deletePat] Error deleting personal access token:', error);
      res.status(500).json({ error: 'Failed to delete personal access token' });
    }
  }

  return {
    createPat,
    listPats,
    deleteCurrentPat,
    deletePat,
  };
}
