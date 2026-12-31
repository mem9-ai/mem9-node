import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';

import { PublicHealthProbe } from './common/api-access.guard';
import { HealthService } from './common/health.service';

@ApiTags('health')
@Controller('health')
export class HealthController {
  public constructor(private readonly healthService: HealthService) {}

  @PublicHealthProbe(true)
  @Get('live')
  public getLiveness() {
    return this.healthService.getLiveness();
  }

  @PublicHealthProbe(true)
  @Get('ready')
  public getReadiness() {
    return this.healthService.getReadiness();
  }
}
