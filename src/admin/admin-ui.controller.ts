import { Controller, Get, Header } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Access } from '../auth/decorators/access.decorator';

/** Public static shell; every administrative data endpoint still requires admin access. */
@Controller()
@Access('public')
export class AdminUiController {
  @Get('admin')
  @Header('Content-Type', 'text/html; charset=utf-8')
  admin() {
    return readFileSync(join(process.cwd(), 'public/admin.html'), 'utf8');
  }

  @Get('admin.js')
  @Header('Content-Type', 'application/javascript; charset=utf-8')
  script() {
    return readFileSync(join(process.cwd(), 'public/admin.js'), 'utf8');
  }
}
