import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { ApiKeyGuard } from './api-key.guard';
import { RateLimitGuard } from './rate-limit.guard';

export const PublicHealthProbe = Reflector.createDecorator<boolean>();

@Injectable()
export class ApiAccessGuard implements CanActivate {
  public constructor(
    private readonly reflector: Reflector,
    private readonly authentication: ApiKeyGuard,
    private readonly rateLimit: RateLimitGuard,
  ) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    // Read only handler metadata, so new routes on any controller are protected.
    if (this.reflector.get(PublicHealthProbe, context.getHandler()) === true) {
      return true;
    }
    if (!(await this.authentication.canActivate(context))) return false;
    return this.rateLimit.canActivate(context);
  }
}
