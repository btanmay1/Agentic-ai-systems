"""The agent loop as a LangGraph graph: model, tools, model, until the model is done.

The gateway saves the conversation after every step, so the graph keeps no state
of its own. Starting and resuming are the same: ask the gateway what comes next.
"""
from typing import Literal, TypedDict

from langgraph.graph import END, START, StateGraph

from . import tools
from .gateway import Gateway, Stopped


class State(TypedDict):
    next: Literal["tools", "end", "waiting"]
    calls: list[str]


def build(gateway: Gateway, workspace: tools.Workspace):
    async def model(state: State) -> dict:
        return await gateway.model()

    async def run_tools(state: State) -> dict:
        waiting = False
        # One after another: calls in one turn can share files.
        for call_id in state["calls"]:
            call = await gateway.start_tool(call_id)
            if call["state"] == "waiting":
                waiting = True
            elif call["state"] == "run":
                output, failed = await tools.execute(workspace, call["name"], call["input"], call["timeoutSeconds"], call["environment"] or {})
                try:
                    files = workspace.changed()
                    if files:
                        await gateway.save_files(files)
                except tools.ToolFailure as e:
                    output, failed = f"{output}\n{e}", True
                await gateway.finish_tool(call_id, output, failed)
        return {"next": "waiting" if waiting else "end"}

    graph = StateGraph(State)
    graph.add_node("model", model)
    graph.add_node("tools", run_tools)
    graph.add_edge(START, "model")
    graph.add_conditional_edges("model", lambda s: s["next"], {"tools": "tools", "end": END})
    graph.add_conditional_edges("tools", lambda s: s["next"], {"waiting": END, "end": "model"})
    return graph.compile()


async def run(gateway: Gateway, workspace: tools.Workspace) -> dict:
    try:
        workspace.restore((await gateway.state())["files"])
        # The gateway enforces the step limit. This one only has to be higher.
        final = await build(gateway, workspace).ainvoke({"next": "end", "calls": []}, {"recursion_limit": 1000})
        return {"status": "waiting" if final["next"] == "waiting" else "completed"}
    except Stopped as s:
        return s.outcome
