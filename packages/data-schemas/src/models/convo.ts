import { Model } from 'mongoose';
import type * as t from '~/types';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import convoSchema from '~/schema/convo';

export function createConversationModel(
  mongoose: typeof import('mongoose'),
): Model<t.IConversation> {
  applyTenantIsolation(convoSchema);
  return (
    mongoose.models.Conversation || mongoose.model<t.IConversation>('Conversation', convoSchema)
  );
}
