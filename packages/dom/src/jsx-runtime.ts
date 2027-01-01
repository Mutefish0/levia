import type { LeviaManagedAttributes } from "levia-js";

export namespace JSX {
  export type Element = any;
  export type LibraryManagedAttributes<_C, P> = LeviaManagedAttributes<P>;

  export interface ElementChildrenAttribute {
    children: {};
  }

  export interface DomAttributes {
    className?: string;
    class?: string;
    id?: string;
    title?: string;
    role?: string;
    style?: string | Record<string, string | number | undefined>;
    textContent?: string | number | boolean;
    transform?: string;
    opacity?: string | number;
    translate?: string;
    scale?: string | number;
    rotate?: string;
    willChange?: string;
    [prop: string]: unknown;
  }

  export interface IntrinsicElements {
    host: DomAttributes;
    div: DomAttributes;
    span: DomAttributes;
    button: DomAttributes;
    p: DomAttributes;
    section: DomAttributes;
    header: DomAttributes;
    footer: DomAttributes;
    main: DomAttributes;
    ul: DomAttributes;
    li: DomAttributes;
    a: DomAttributes;
    input: DomAttributes;
    canvas: DomAttributes;
    [elemName: string]: DomAttributes;
  }
}
