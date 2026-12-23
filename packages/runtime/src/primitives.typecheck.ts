import {
  useState,
  useMemo,
  useEffect,
  useList,
  useResource,
  If,
  List,
  type Reactive,
  type StateSetter,
  type i32,
  type bool,
  type f32,
  type i64,
} from "./primitives.ts";

type ParticleInit = {
  x: f32;
  y: f32;
};

function acceptProps(_props: {
  tick: Reactive<i32>;
  initialX: f32;
  flag: Reactive<bool>;
}) {}

function contracts() {
  const [count, setCount] = useState<i32>(0);
  setCount(count + 1);
  setCount((staged) => staged + 1);

  const even = useMemo<bool>(() => count % 2 === 0);
  const result = useMemo<f32>(() => (even ? count * 2 : 1));

  // useState value is Reactive<T>
  const reactiveCount: Reactive<i32> = count;
  const countSetter: StateSetter<i32> = setCount;
  void reactiveCount;
  void countSetter;

  useEffect(() => {
    setCount(result);
  }, [count, result, even]);

  const particles = useList<ParticleInit>([{ x: 0, y: 0 }]);
  const emptyList = useList<ParticleInit>();
  const addedId: number = particles.add({ x: 1, y: 2 });
  const firstItem = particles.at(0);
  if (firstItem && particles.length > 1) {
    particles.swap(firstItem.id, addedId);
  }
  particles.remove(addedId);
  emptyList.clear();

  const handle = useResource(
    () => ({ id: 1, count }),
    (res) => {
      void res.id;
      void count;
    },
  );
  void handle.id;
  useResource(
    () => 0,
    () => {
      void count;
    },
  );

  // Pure bit-width props accept plain literals, list item fields, or reactive snapshots
  acceptProps({ tick: count, initialX: 42, flag: even });
  acceptProps({ tick: count, initialX: count, flag: even });

  If({ when: even, children: null, else: null });
  List({
    of: particles,
    children: (item) => {
      const _itemId: number = item.id;
      const _itemX: f32 = item.x;
      const _eq: boolean = count === item.id;
      void _eq;
      acceptProps({ tick: count, initialX: item.x, flag: even });
      // @ts-expect-error list item fields are plain frozen values, NOT Reactive
      useEffect(() => {}, [item.x]);
      // @ts-expect-error plain frozen list item field cannot be passed as Reactive<T>
      acceptProps({ tick: item.x, initialX: 0, flag: even });
      void _itemId;
      void _itemX;
      return null;
    },
  });

  for (const item of particles) {
    const _id: number = item.id;
    const _x: f32 = item.x;
    void _id;
    void _x;
    // @ts-expect-error list item fields are read-only
    item.x = 1;
  }

  const plainI32: i32 = 10;

  // @ts-expect-error useState value is read-only (no .next)
  count.next = 1;
  // @ts-expect-error useState value is read-only (no .update)
  count.update((p) => p + 1);
  // @ts-expect-error useMemo takes only one argument
  useMemo<i32>(() => 0, [count]);
  // @ts-expect-error ordinary numbers are not reactive
  useEffect(() => {}, [1]);
  // @ts-expect-error plain fixed-width i32 is NOT reactive
  useEffect(() => {}, [plainI32]);
  // @ts-expect-error a plain boolean cannot be a dependency
  useEffect(() => {}, [true]);
  // @ts-expect-error setter is not reactive and cannot be a dependency
  useEffect(() => {}, [setCount]);
  // @ts-expect-error empty deps
  useEffect(() => {}, []);
  // @ts-expect-error expressions produce plain number, not Reactive<i32>
  acceptProps({ tick: count + 1, initialX: 0, flag: even });
  // @ts-expect-error plain literal cannot be passed to Reactive<i32>
  acceptProps({ tick: 123, initialX: 0, flag: even });
  // @ts-expect-error incompatible underlying scalar (bool vs number)
  const wrongBool: Reactive<bool> = count;
  // @ts-expect-error incompatible underlying scalar (bigint vs number)
  const wrongBig: Reactive<i64> = count;
  // @ts-expect-error derived values are read only (no .next)
  result.next = 1;
  // @ts-expect-error derived values are read only (no .update)
  result.update((p) => p + 1);
  // Standard TS primitive types (number, boolean, string) are valid scalar columns
  const [_numState, _setNumState] = useState<number>(0);
  const [_boolState, _setBoolState] = useState<boolean>(false);
  const [_strState, _setStrState] = useState<string>("hi");
  const _strList = useList<{ label: string }>();
  void _numState;
  void _setNumState;
  void _boolState;
  void _setBoolState;
  void _strState;
  void _setStrState;
  void _strList;
  // @ts-expect-error mutable object is not a valid scalar type
  useState<{ a: number }>({ a: 1 });
  // @ts-expect-error mutable array is not a valid scalar type
  useState<number[]>([1, 2]);
  // @ts-expect-error scalar list is forbidden
  useList<i32>();
  // @ts-expect-error list item must omit id (auto-generated as number)
  useList<{ id: number; x: f32 }>();
  // @ts-expect-error list item fields must be scalar types (no nested objects/arrays)
  useList<{ nested: { a: number } }>();
  // @ts-expect-error add() forbids passing custom id
  particles.add({ id: addedId, x: 1, y: 2 });
  // @ts-expect-error initialItems forbids passing custom id
  useList<ParticleInit>([{ id: addedId, x: 1, y: 2 }]);
  // @ts-expect-error useResource requires mandatory dispose callback
  useResource(() => 123);
  void wrongBool;
  void wrongBig;
}
void contracts;
