import { Module } from '@nestjs/common';
import { AdminUiController } from './admin-ui.controller';

/** Serve the administrative browser shell without exposing privileged account data. */
@Module({ controllers: [AdminUiController] })
export class AdminUiModule {}
