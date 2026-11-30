import { Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';

// Export the same Prisma provider to each feature; Nest shares one instance per application context.
/** Share one Prisma client and transaction boundary within each Nest application process. */
@Module({
  providers: [PrismaService],
  exports: [PrismaService],
})
export class DatabaseModule {}
