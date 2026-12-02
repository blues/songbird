/**
 * Drop-in stand-in for `aws-amplify/auth`, installed only by the Vite dev
 * server when Playwright sets VITE_E2E_AUTH=1. Nothing in the app imports this
 * file, and `vite build` does not alias it, so production bundles keep the
 * real Amplify client.
 *
 * `import.meta.env.DEV` is folded to false in production builds. If this
 * module were ever bundled by mistake, every session call stays logged out.
 */

export const E2E_AUTH_STORAGE_KEY = 'songbird-e2e-auth';

const E2E_EMAIL = 'e2e-admin@songbird.test';
const E2E_USER_ID = 'e2e-admin-sub';

export const e2eUser = {
  username: 'e2e-admin',
  userId: E2E_USER_ID,
  signInDetails: {
    loginId: E2E_EMAIL,
    authFlowType: 'USER_SRP_AUTH' as const,
  },
};

function sessionRequested(): boolean {
  return import.meta.env.DEV && localStorage.getItem(E2E_AUTH_STORAGE_KEY) === '1';
}

function unauthenticated(): Error {
  return Object.assign(new Error('User needs to be authenticated to call this API.'), {
    name: 'UserUnAuthenticatedException',
  });
}

function idToken() {
  return {
    payload: {
      sub: E2E_USER_ID,
      email: E2E_EMAIL,
      name: 'E2E Admin',
      'cognito:groups': ['Admin'],
    },
    toString: () => 'e2e-id-token',
  };
}

export async function getCurrentUser() {
  if (!sessionRequested()) {
    throw unauthenticated();
  }
  return e2eUser;
}

export async function fetchAuthSession() {
  if (!sessionRequested()) {
    return { tokens: undefined };
  }
  return {
    tokens: {
      idToken: idToken(),
      accessToken: {
        payload: { sub: E2E_USER_ID },
        toString: () => 'e2e-access-token',
      },
    },
  };
}

export async function fetchUserAttributes(): Promise<Record<string, string>> {
  if (!sessionRequested()) {
    throw unauthenticated();
  }
  return {
    sub: E2E_USER_ID,
    email: E2E_EMAIL,
    name: 'E2E Admin',
  };
}

export async function signOut(): Promise<void> {
  localStorage.removeItem(E2E_AUTH_STORAGE_KEY);
}

export async function updateUserAttribute() {
  return { isUpdated: true, nextStep: { updateAttributeStep: 'DONE' } };
}

export async function updateUserAttributes() {
  return { isUpdated: true };
}

async function cognitoNotAvailable(): Promise<never> {
  throw new Error('Cognito is stubbed in Playwright. This call is not part of the smoke suite.');
}

// Named exports the Amplify UI authenticator machine imports. Smoke tests never
// reach the sign-in, sign-up, or password flows that call them.
export const signIn = cognitoNotAvailable;
export const signUp = cognitoNotAvailable;
export const confirmSignIn = cognitoNotAvailable;
export const confirmSignUp = cognitoNotAvailable;
export const resetPassword = cognitoNotAvailable;
export const confirmResetPassword = cognitoNotAvailable;
export const resendSignUpCode = cognitoNotAvailable;
export const signInWithRedirect = cognitoNotAvailable;
export const autoSignIn = cognitoNotAvailable;
export const confirmUserAttribute = cognitoNotAvailable;
export const sendUserAttributeVerificationCode = cognitoNotAvailable;
export const updatePassword = cognitoNotAvailable;
export const deleteUser = cognitoNotAvailable;
