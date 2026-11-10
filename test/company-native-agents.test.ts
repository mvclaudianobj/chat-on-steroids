import {expect,it} from 'vitest';
import {emptyCompany} from '../src/shared/company.js';
import {nativeCompanySeatSession} from '../src/renderer/company-native-agents.js';

it('opens only native workers for an explicitly CEO-confirmed seat',()=>{
  const company=emptyCompany();
  company.suggestedChatBindings={marks1:{sessionId:'suggested-id',conversationId:'suggested-chat'}};
  expect(nativeCompanySeatSession(company,'marks1')).toBeNull();
  company.confirmedChatBindings.marks1={sessionId:'confirmed-session',conversationId:'confirmed-chat',confirmedBy:'ceo',confirmedAt:1};
  expect(nativeCompanySeatSession(company,'marks1')).toBe('confirmed-session');
  expect(nativeCompanySeatSession(company,'marks9')).toBeNull();
  company.demo=true;
  expect(nativeCompanySeatSession(company,'marks1')).toBeNull();
  company.demo=false;
  delete company.confirmedChatBindings.marks1;
  expect(nativeCompanySeatSession(company,'marks1')).toBeNull();
});
