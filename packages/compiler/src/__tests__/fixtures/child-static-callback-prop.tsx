import { List, useList, useMemo, useState, type i32 } from "levia-js";

type Item = { n: i32 };

function Button(props: { id: string; title: string; onClick: () => void }) {
  return (
    <button id={props.id} onClick={props.onClick}>
      {props.title}
    </button>
  );
}

function ScaledCounter(props: { factor: i32 }) {
  const [base, setBase] = useState<i32>(props.factor * 2);
  const doubled = useMemo<i32>(() => base * props.factor);
  return <span id="scaled">{doubled}</span>;
}

function Row(props: { n: i32; step: i32; onPick: (v: i32) => void }) {
  return (
    <li data-row={props.n} onClick={() => props.onPick(props.n + props.step)}>
      {props.n + props.step}
    </li>
  );
}

export function App(props: { onDone: (v: i32) => void }) {
  const [count, setCount] = useState<i32>(0);
  const factor = 3;
  const step = 10;
  const rows = useList<Item>([{ n: 1 }, { n: 2 }]);

  const inc = () => {
    setCount(count + 1);
  };
  const pick = (v: i32) => {
    setCount(v);
  };
  const finish = () => {
    props.onDone(count);
  };

  return (
    <div>
      <span id="out">{count}</span>
      <ScaledCounter factor={factor} />
      <Button id="inc" title="Increment" onClick={inc} />
      <Button id="done" title="Done" onClick={finish} />
      <ul>
        <List of={rows}>
          {(item) => <Row n={item.n} step={step} onPick={pick} />}
        </List>
      </ul>
    </div>
  );
}
