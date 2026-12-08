import { Controller, Get, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CloudVisorService } from './cloud-visor.service';

@Controller('cloud-visor')
export class CloudVisorController {
  constructor(private readonly cloudVisorService: CloudVisorService) {}

  @Get('status')
  @UseGuards(JwtAuthGuard)
  getStatus() {
    return this.cloudVisorService.getStatus();
  }

  @Post('sync-now')
  @UseGuards(JwtAuthGuard)
  async syncNow() {
    return this.cloudVisorService.syncAll();
  }
}
