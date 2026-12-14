import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { createDatabase, destroyDatabase, type PlatformDatabase } from '@platform/database';
import { loadApiConfig } from './config.js';

@Injectable()
export class ApiDatabaseService implements OnModuleDestroy {
  public readonly database: PlatformDatabase = (() => {
    const config = loadApiConfig();
    return createDatabase(config.DATABASE_URL, { maxConnections: config.DATABASE_POOL_MAX });
  })();

  public async onModuleDestroy(): Promise<void> {
    await destroyDatabase(this.database);
  }
}
