import { accessMeta } from './access-meta';

const IMP = ['name'];

export const ACCESS = {
  noSession: accessMeta({ access: { on: 'none' } }),
  readAny: accessMeta({ access: { scope: 'read', on: 'any' } }),
  manageAny: accessMeta({ access: { scope: 'manage', on: 'any' } }),
  readHost: accessMeta({ access: { scope: 'read', on: 'host' } }),
  readImp: accessMeta({ access: { scope: 'read', on: 'imp', fields: IMP } }),
  execImp: accessMeta({ access: { scope: 'exec', on: 'imp', fields: IMP } }),
  manageImp: accessMeta({ access: { scope: 'manage', on: 'imp', fields: IMP } }),
  manageImpNoGrantable: accessMeta({
    access: { scope: 'manage', on: 'imp', fields: IMP, noGrantable: true },
  }),
  manageHost: accessMeta({ access: { scope: 'manage', on: 'host' } }),
  manageImage: accessMeta({ access: { scope: 'manage', on: 'image' } }),
  manageHeldImage: accessMeta({ access: { scope: 'manage', on: 'image', held: true } }),
  manageGrant: accessMeta({
    access: { scope: 'manage', on: 'grant', fields: IMP, secretField: 'secret' },
  }),
};
