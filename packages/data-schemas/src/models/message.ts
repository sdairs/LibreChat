import { Model } from 'mongoose';
import type * as t from '~/types';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import messageSchema from '~/schema/message';

export function createMessageModel(mongoose: typeof import('mongoose')): Model<t.IMessage> {
  applyTenantIsolation(messageSchema);
  return mongoose.models.Message || mongoose.model<t.IMessage>('Message', messageSchema);
}
