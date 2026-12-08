import { Global, Module } from '@nestjs/common';
import { CloudVisorService } from './cloud-visor.service';
import { CloudVisorController } from './cloud-visor.controller';

@Global()
@Module({
  providers: [CloudVisorService],
  controllers: [CloudVisorController],
  exports: [CloudVisorService],
})
export class CloudVisorModule {}
