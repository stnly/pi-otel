// The one Chord specifier a plugin facet may import (resolved by the running Pi's Chord, not this package's dev chord).
declare module "@earendil-works/chord/plugins" {
  export function pluginFile(path: string): string;
}
