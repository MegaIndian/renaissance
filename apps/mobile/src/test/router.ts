/** A stand-in for expo-router's hooks; each test reads the calls from `router`. */
export const router = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  canGoBack: jest.fn(() => true),
  canDismiss: jest.fn(() => true),
  dismissAll: jest.fn(),
};

export const params: Record<string, string> = {};

export const navigation = { setOptions: jest.fn() };

export function expoRouterMock() {
  return {
    useRouter: () => router,
    useLocalSearchParams: () => params,
    useNavigation: () => navigation,
    useRootNavigationState: () => ({ key: 'root' }),
    usePathname: () => '/',
    router,
    Stack: { Screen: () => null },
  };
}
