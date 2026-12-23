"""Create two synthetic runs for a quick dashboard walkthrough."""
from runtrack import Client


def main():
    client = Client()
    for name, lr in (("baseline", 2e-5), ("higher-lr", 4e-5)):
        run = client.start("demo", name, model="Qwen/Qwen2.5-7B",
                           revision="demo", config={"lr": lr, "synthetic": True})
        for step in range(1, 31):
            run.log(step * 10, metrics={"loss": 0.5 + 1.8 / (1 + step * lr * 6000)},
                    tokens={"training": 8192})
        run.log(300, metrics={"eval_accuracy": 0.71 if name == "baseline" else 0.73},
                tokens={"input": 512, "output": 128})
        run.finish()
        print(f"Created {name}: {run.id}")


if __name__ == "__main__":
    main()
