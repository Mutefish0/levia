import {
  List,
  useEffect,
  useList,
  useMemo,
  useState,
  type Reactive,
} from "levia-js";

type RowItem = { rowId: number; label: string };

function Row(props: {
  id: number;
  rowId: number;
  initialLabel: string;
  index: number;
  updateTick: Reactive<number>;
  selected: Reactive<number>;
  onSelect: (rid: number) => void;
  onRemove: (id: number) => void;
}) {
  const [label, setLabel] = useState<string>(props.initialLabel);

  useEffect(() => {
    if (props.updateTick > 0 && props.index % 2 === 0) {
      setLabel(label + " !!!");
    }
  }, [props.updateTick]);

  return (
    <tr className={props.selected === props.rowId ? "danger" : ""}>
      <td>{props.rowId}</td>
      <td>
        <a onClick={() => props.onSelect(props.rowId)}>{label}</a>
      </td>
      <td>
        <button data-remove={props.rowId} onClick={() => props.onRemove(props.id)}>x</button>
      </td>
    </tr>
  );
}

export function App() {
  const [selected, setSelected] = useState<number>(-1);
  const [updateTick, setUpdateTick] = useState<number>(0);
  const [active, setActive] = useState<boolean>(false);
  const [title, setTitle] = useState<string>("Levia");
  const banner = useMemo<string>(() => (active ? title + "!" : title));
  const rows = useList<RowItem>([
    { rowId: 1, label: "red table" },
    { rowId: 2, label: "blue chair" },
    { rowId: 3, label: "green desk" },
    { rowId: 4, label: "white lamp" },
  ]);

  return (
    <div>
      <h1 id="banner">{banner}</h1>
      <button id="toggle" onClick={() => { setActive(!active); }}>Toggle</button>
      <button id="rename" onClick={() => { setTitle("Levia JS"); }}>Rename</button>
      <button id="update" onClick={() => { setUpdateTick(updateTick + 1); }}>Update</button>
      <table>
        <tbody>
          <List of={rows}>
            {(item, index) => (
              <Row
                id={item.id}
                rowId={item.rowId}
                initialLabel={item.label}
                index={index}
                updateTick={updateTick}
                selected={selected}
                onSelect={(rid: number) => { setSelected(rid); }}
                onRemove={rows.remove}
              />
            )}
          </List>
        </tbody>
      </table>
    </div>
  );
}
