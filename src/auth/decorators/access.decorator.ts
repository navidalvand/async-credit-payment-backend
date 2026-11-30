import { SetMetadata } from '@nestjs/common';

// Route metadata is interpreted by the global guard; protected routes default to user access.

export const Access = (role: 'public' | 'admin' | 'user') => SetMetadata('access', role);
