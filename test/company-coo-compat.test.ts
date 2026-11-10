import { expect, it } from 'vitest';
import { companySnapshotSchema, emptyCompany } from '../src/shared/company.js';

it('retains newer category switches from a persisted COO policy without granting ownership', () => {
  const state = emptyCompany();
  const categories = {network:true,gitPush:true,secrets:true,release:true,remote:true};
  const input = {...state,cooHostApproval:{...state.cooHostApproval,enabled:true,epoch:3,categories}};
  const parsed = companySnapshotSchema.parse(input);
  expect(parsed.cooHostApproval.categories).toEqual(categories);
  expect(parsed.confirmedChatBindings).toEqual({});
  expect(companySnapshotSchema.parse(JSON.parse(JSON.stringify(parsed))).cooHostApproval.categories).toEqual(categories);
  const audit = {at:1,actor:'marks-coo' as const,conversationId:'synthetic-conversation',sessionId:null,
    requestId:null,seat:null,cardId:'synthetic-card',fingerprint:'0123456789abcdef',tool:'exec_command',
    decision:'held-risk' as const,reason:'test',epoch:3,category:'disaster',command:'synthetic'};
  expect(companySnapshotSchema.parse({...input,cooHostApproval:{...input.cooHostApproval,audit:[audit]}})
    .cooHostApproval.audit[0]).toMatchObject({category:'disaster',command:'synthetic'});
});

it('rejects invalid categories rather than stripping unknown policy data', () => {
  const state = emptyCompany();
  expect(companySnapshotSchema.safeParse({...state,cooHostApproval:{...state.cooHostApproval,
    categories:{network:true,gitPush:true,secrets:true,release:true,remote:true,unsafe:true}}}).success).toBe(false);
  expect(companySnapshotSchema.safeParse({...state,cooHostApproval:{...state.cooHostApproval,
    categories:{network:'enabled',gitPush:true,secrets:true,release:true,remote:true}}}).success).toBe(false);
});
