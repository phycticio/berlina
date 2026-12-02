// Command line for the server, run inside the container:
//   node server/cli.ts create-user <username> --name "Full Name" --email a@b.c [--admin | --groups a,b]
//   node server/cli.ts set-groups <username> a,b
//   node server/cli.ts set-password <username>
//   node server/cli.ts delete-user <username>
//   node server/cli.ts list-users
// The password is read from the BERLINA_NEW_PASSWORD environment variable, never from arguments.
import { parseArgs } from 'node:util';
import { audit } from './audit.ts';
import { UserError, createUser, deleteUser, listUsers, setPassword, updateUser } from './users.ts';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { name: { type: 'string' }, email: { type: 'string' }, admin: { type: 'boolean', default: false }, groups: { type: 'string' } },
});
const [command, username, arg] = positionals;
const groupList = (s: string | undefined) => (s ?? '').split(',').map((g) => g.trim()).filter(Boolean);
const password = process.env.BERLINA_NEW_PASSWORD ?? '';

try {
  switch (command) {
    case 'create-user': {
      const user = await createUser({
        username,
        displayName: values.name,
        email: values.email,
        groups: values.groups !== undefined ? groupList(values.groups) : values.admin ? ['admins'] : ['family'],
        password,
      });
      audit({ actor: 'cli', action: 'user.create', target: user.username, details: { groups: user.groups } });
      console.log(`Created ${user.username} (${user.groups.join(', ')}).`);
      break;
    }
    case 'set-groups': {
      const before = listUsers().find((u) => u.username === username)?.groups;
      const user = updateUser(username ?? '', { groups: groupList(arg) });
      audit({ actor: 'cli', action: 'user.update', target: user.username, details: { groups: { from: before, to: user.groups } } });
      console.log(`${user.username}: ${user.groups.join(', ')}.`);
      break;
    }
    case 'set-password':
      await setPassword(username ?? '', password);
      audit({ actor: 'cli', action: 'password.reset', target: username });
      console.log(`Password changed for ${username}. Their Berlina sessions were ended.`);
      break;
    case 'delete-user':
      deleteUser(username ?? '');
      audit({ actor: 'cli', action: 'user.delete', target: username });
      console.log(`Deleted ${username}.`);
      break;
    case 'list-users':
      for (const u of listUsers()) console.log(`${u.username}\t${u.displayName}\t${u.email}\t${u.groups.join(',')}${u.disabled ? '\tDISABLED' : ''}`);
      break;
    default:
      console.error('Usage: cli.ts create-user <username> --name "Full Name" --email a@b.c [--admin | --groups a,b] | set-groups <username> a,b | set-password <username> | delete-user <username> | list-users');
      process.exit(2);
  }
} catch (err) {
  if (err instanceof UserError) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
  throw err;
}
