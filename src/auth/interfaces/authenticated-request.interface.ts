import { Request } from 'express';

export type Identity = {
  role: 'admin' | 'user';
  userId?: string;
};
export type AuthRequest = Request & {
  identity: Identity;
};
