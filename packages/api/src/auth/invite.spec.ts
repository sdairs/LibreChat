import { createInvite, getInvite } from './invite';

import type { InviteDeps } from './invite';

interface StoredToken {
  email: string;
  token: string;
  createdAt: number;
  expiresIn: number;
}

/**
 * In-memory stand-in for the token DAL that mirrors its create/find contract: `createToken` stores
 * verbatim and records the payload it received; `findToken` matches on the hashed token and a
 * case-insensitive email. Lets the invite logic run end-to-end without a database.
 */
function makeDeps(): {
  deps: InviteDeps;
  created: Parameters<InviteDeps['createToken']>[0][];
} {
  const store: StoredToken[] = [];
  const created: Parameters<InviteDeps['createToken']>[0][] = [];
  const deps: InviteDeps = {
    createToken: async (data) => {
      created.push(data);
      store.push(data);
      return data;
    },
    findToken: async ({ token, email }) =>
      store.find(
        (row) => row.token === token && row.email.toLowerCase() === email.toLowerCase(),
      ) ?? null,
  };
  return { deps, created };
}

describe('createInvite', () => {
  test('creates a token without fabricating a userId', async () => {
    const { deps, created } = makeDeps();

    const encodedToken = await createInvite('invitee@example.com', deps);

    expect(typeof encodedToken).toBe('string');
    expect(created).toHaveLength(1);
    expect(created[0].email).toBe('invitee@example.com');
    expect(created[0].expiresIn).toBe(604800);
    expect(created[0]).not.toHaveProperty('userId');
    expect(typeof created[0].token).toBe('string');
  });

  test('stores a hashed token, not the raw encoded token returned to the caller', async () => {
    const { deps, created } = makeDeps();

    const encodedToken = (await createInvite('invitee@example.com', deps)) as string;

    expect(created[0].token).not.toBe(decodeURIComponent(encodedToken));
  });

  test('returns an error object when token creation throws', async () => {
    const deps: InviteDeps = {
      createToken: async () => {
        throw new Error('db down');
      },
      findToken: async () => null,
    };

    const result = await createInvite('invitee@example.com', deps);

    expect(result).toEqual({ message: 'Error creating invite' });
  });
});

describe('getInvite', () => {
  test('round-trips a freshly created invite by encoded token and email', async () => {
    const { deps } = makeDeps();

    const encodedToken = (await createInvite('invitee@example.com', deps)) as string;
    const invite = (await getInvite(encodedToken, 'invitee@example.com', deps)) as StoredToken;

    expect(invite.email).toBe('invitee@example.com');
    expect(invite).not.toHaveProperty('error');
  });

  test('matches the invite email case-insensitively', async () => {
    const { deps } = makeDeps();

    const encodedToken = (await createInvite('Invitee@Example.com', deps)) as string;
    const invite = (await getInvite(encodedToken, 'invitee@example.com', deps)) as StoredToken;

    expect(invite).not.toHaveProperty('error');
  });

  test('returns an error when the email does not match the invite', async () => {
    const { deps } = makeDeps();

    const encodedToken = (await createInvite('invitee@example.com', deps)) as string;
    const invite = (await getInvite(encodedToken, 'someone-else@example.com', deps)) as {
      error: boolean;
      message: string;
    };

    expect(invite.error).toBe(true);
    expect(invite.message).toBe('Invite not found or email does not match');
  });

  test('returns an error for an unknown token', async () => {
    const { deps } = makeDeps();

    const invite = (await getInvite('nonexistent-token', 'invitee@example.com', deps)) as {
      error: boolean;
    };

    expect(invite.error).toBe(true);
  });
});
