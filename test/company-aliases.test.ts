import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { COMPANY_ROLES, companyDisplayLabel, companySnapshotSchema, emptyCompany } from '../src/shared/company.js';
import { companyIpcSchema } from '../src/main/company-ipc.js';
import { getCompany, initCompanyStore, mutateCompany, resetCompanyStoreForTests } from '../src/main/company-store.js';

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(tmpdir(), 'marks-alias-')); initCompanyStore(dir); });
afterEach(async () => { resetCompanyStoreForTests(); await fs.rm(dir, { recursive: true, force: true }); });

describe('company employee and role display aliases', () => {
  it('migrates legacy Company snapshots without altering fixed technical identities', async () => {
    const legacy = emptyCompany();
    delete (legacy.company as Partial<typeof legacy.company>).seatAliases;
    delete (legacy.company as Partial<typeof legacy.company>).roleAliases;
    const parsed = companySnapshotSchema.parse(legacy);
    expect(parsed.company.seatAliases).toEqual({});
    expect(parsed.company.roleAliases).toEqual({});
    expect(parsed.company.seats).toEqual(['marks1', 'marks2', 'marks3', 'marks4', 'marks5']);
    expect(parsed.company.roles).toEqual(COMPANY_ROLES);
    expect(companyDisplayLabel(parsed, 'marks1')).toBe('marks1');
    expect(companyDisplayLabel(parsed, 'marks-cto')).toBe('marks-cto');
    const file = path.join(dir, 'company', 'company.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(legacy));
    expect((await getCompany()).company.seatAliases).toEqual({});
  });

  it('persists employee and job aliases, showing immutable IDs alongside the names', async () => {
    const original = await getCompany();
    const saved = await mutateCompany('displayAlias', { principal: 'marks4', alias: 'Edith' });
    expect(saved.company.seatAliases).toEqual({ marks4: 'Edith' });
    expect(companyDisplayLabel(saved, 'marks4')).toBe('Edith (marks4)');
    const roleSaved = await mutateCompany('displayAlias', { principal: 'marks-cto', alias: 'Calvin' });
    expect(companyDisplayLabel(roleSaved, 'marks-cto')).toBe('Calvin (marks-cto)');
    expect(roleSaved.company.seats).toEqual(original.company.seats);
    expect(roleSaved.company.roles).toEqual(original.company.roles);
    expect(roleSaved.company.roleAssignments).toEqual(original.company.roleAssignments);
    expect(roleSaved.confirmedChatBindings).toEqual(original.confirmedChatBindings);
    expect(roleSaved.cooHostApproval).toEqual(original.cooHostApproval);
    expect(roleSaved.delegation).toEqual(original.delegation);
    resetCompanyStoreForTests(); initCompanyStore(dir);
    expect(companyDisplayLabel(await getCompany(), 'marks4')).toBe('Edith (marks4)');
    expect(companyDisplayLabel(await getCompany(), 'marks-cto')).toBe('Calvin (marks-cto)');
  });

  it('revoke/remove only the chosen alias without revoking authentication or chat grants', async () => {
    await mutateCompany('displayAlias', { principal:'marks4', alias:'Edith' });
    await mutateCompany('displayAlias', { principal:'marks-cto', alias:'Calvin' });
    const before = await getCompany();
    const cleared = await mutateCompany('displayAlias', { principal:'marks4', alias:null });
    expect(companyDisplayLabel(cleared,'marks4')).toBe('marks4');
    expect(companyDisplayLabel(cleared,'marks-cto')).toBe('Calvin (marks-cto)');
    expect(cleared.company.roleAssignments).toEqual(before.company.roleAssignments);
    expect(cleared.confirmedChatBindings).toEqual(before.confirmedChatBindings);
    expect(cleared.cooHostApproval.epoch).toBe(before.cooHostApproval.epoch);
    expect((await mutateCompany('displayAlias', {principal:'marks-cto',alias:null})).company.roleAliases).toEqual({});
  });

  it('rejects unknown identities, whitespace, control characters and overlong aliases', async () => {
    for (const principal of ['marks99','marks0','marks-unknown','ceo','__proto__']) {
      expect(companyIpcSchema.safeParse({action:'displayAlias',payload:{principal,alias:'Edith'}}).success).toBe(principal === 'marks99');
      await expect(mutateCompany('displayAlias',{principal,alias:'Edith'})).rejects.toThrow();
    }
    for (const alias of ['  ', 'bad\nname', 'bad\u0000name', 'x'.repeat(61)]) {
      expect(companyIpcSchema.safeParse({action:'displayAlias',payload:{principal:'marks4',alias}}).success).toBe(false);
      await expect(mutateCompany('displayAlias',{principal:'marks4',alias})).rejects.toThrow();
    }
    expect(companyIpcSchema.safeParse({action:'displayAlias',payload:{principal:'marks4',alias:' Edith '}}).success).toBe(true);
    expect((await mutateCompany('displayAlias',{principal:'marks4',alias:' Edith '})).company.seatAliases.marks4).toBe('Edith');
    expect(companyIpcSchema.safeParse({action:'displayAlias',payload:{principal:'marks4',alias:null,grant:true}}).success).toBe(false);
  });

  it('prunes aliases of deconfigured seats and rejects alias maps with invalid keys', async () => {
    await mutateCompany('displayAlias', {principal:'marks5',alias:'Old seat'});
    await mutateCompany('displayAlias', {principal:'marks-cto',alias:'Engineering chief'});
    const reduced=await mutateCompany('configure', {name:'Chat Marks',seatCount:4});
    expect(reduced.company.seatAliases).toEqual({});
    expect(companyDisplayLabel(reduced,'marks-cto')).toBe('Engineering chief (marks-cto)');
    const invalid=emptyCompany();
    invalid.company.seatAliases={marks9:'Invalid'};
    expect(companySnapshotSchema.safeParse(invalid).success).toBe(false);
    const alsoInvalid=emptyCompany();
    alsoInvalid.company.roleAliases={'marks-unknown':'Invalid'} as typeof alsoInvalid.company.roleAliases;
    expect(companySnapshotSchema.safeParse(alsoInvalid).success).toBe(false);
  });

  it('ships translated UI labels across every Company locale', async () => {
    const localesDir=new URL('../src/renderer/locales/',import.meta.url);
    const files=(await fs.readdir(localesDir)).filter(name=>name.endsWith('.json'));
    expect(files.length).toBeGreaterThanOrEqual(12);
    for (const file of files) {
      const catalog=JSON.parse(await fs.readFile(new URL(file,localesDir),'utf8')) as Record<string,string>;
      for (const key of ['Employee aliases','Role aliases','Display alias','Save alias','Clear alias','Aliases affect display only. Technical IDs and permissions never change.']) {
        expect(catalog[key],`${file}: ${key}`).toBeTruthy();
      }
    }
  });
});
