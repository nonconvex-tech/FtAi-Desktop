use std::collections::HashSet;

use ftai_session::{Event, SurfaceOp};
use serde_json::{Value, json};

use super::super::delivery;
use super::sources::{Access, entries};
use super::{Error, MAX_LIMIT, PAGE, READ, Request, SEARCH};

fn push(events: &mut Vec<Event>, mut e: Event) {
    e.seq = events.len() as u64;
    e.time = e.seq + 1;
    events.push(e);
}

fn user(text: &str) -> Event {
    Event::surface(
        "user/message",
        json!({"role":"user","source":{"kind":"user","rpcId":"human"},"content":[{"type":"text","text":text}]}),
    )
}

fn call(events: &[Event], session: &str, args: Value) -> Result<Value, Error> {
    let access = Access::default();
    let request = Request::parse(
        if args.get("ref").is_some() {
            READ
        } else {
            SEARCH
        },
        &args,
    )?;
    request.answer(session, entries(events, &HashSet::new(), &access))
}

#[test]
fn pages_keep_unicode_offsets_and_reject_stale_or_foreign_references() {
    let mut events = vec![];
    let text = "中📌e\u{301}\n关键字𠮷".repeat(1200);
    push(&mut events, user(&text));
    let result = call(&events, "A", json!({"query":"关键字"})).unwrap();
    let hit = &result["results"][0];
    assert_eq!(hit["offset"], 5);
    let mut args = json!({"ref":hit["ref"],"limit":MAX_LIMIT});
    let mut joined = String::new();
    loop {
        let page = call(&events, "A", args.clone()).unwrap();
        assert_eq!(page["offset"], joined.chars().count());
        joined.push_str(page["text"].as_str().unwrap());
        if page["complete"] == true {
            assert!(page["nextOffset"].is_null());
            break;
        }
        args["offset"] = page["nextOffset"].clone();
    }
    assert_eq!(joined, text);
    assert_eq!(call(&events, "B", args.clone()), Err(Error::Unavailable));
    events[0].data["content"][0]["text"] = text.replace("关键字", "新版本").into();
    assert_eq!(call(&events, "A", args), Err(Error::Unavailable));
}

#[test]
fn search_cursor_is_bound_to_session_query_role_and_stable_across_appends() {
    let mut events = vec![];
    for i in 0..PAGE + 2 {
        push(&mut events, user(&format!("K{i}")));
    }
    let first = call(&events, "A", json!({"query":"K","role":"user"})).unwrap();
    let mut args = json!({"query":"K","role":"user","cursor":first["nextCursor"]});
    push(&mut events, user("K newest"));
    let second = call(&events, "A", args.clone()).unwrap();
    let values: Vec<_> = second["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["snippet"].as_str().unwrap())
        .collect();
    assert_eq!(values, ["K1", "K0"]);
    assert!(second["nextCursor"].is_null());
    assert_eq!(call(&events, "B", args.clone()), Err(Error::Unavailable));
    args["query"] = "K1".into();
    assert_eq!(call(&events, "A", args.clone()), Err(Error::Unavailable));
    args["query"] = "K".into();
    args.as_object_mut().unwrap().remove("role");
    assert_eq!(call(&events, "A", args), Err(Error::Unavailable));
}

#[test]
fn hidden_blocks_unadmitted_inputs_and_subagent_parent_history_are_excluded() {
    let mut events = vec![];
    push(&mut events, user("parent"));
    push(
        &mut events,
        Event::new("session/end-seed", json!({"inherited":true})),
    );
    let reference =
        call(&events, "fork", json!({"query":"parent"})).unwrap()["results"][0]["ref"].clone();
    assert!(reference.is_string());
    push(&mut events, Event::new("subagent/descriptor", json!({})));
    assert_eq!(
        call(&events, "fork", json!({"ref":reference})),
        Err(Error::Unavailable)
    );
    push(
        &mut events,
        Event::new(
            "agent/inbox/spliced",
            json!({"inserted":[user("hidden").data]}),
        ),
    );
    let mut delegation = user("hidden");
    delegation.data["source"] = json!({"kind":"user"});
    push(&mut events, delegation);
    let mut assistant = Event::surface(
        "assistant/message",
        json!({"stream":["hidden"],"message":{
            "role":"assistant", "source":{"kind":"model","replayState":"hidden"},
            "content":[{"type":"reasoning","text":"hidden"},{"type":"tool-call","arguments":"hidden"},{"type":"text","text":"visible"}]
        }}),
    );
    push(&mut events, assistant.clone());
    assistant.data["interrupted"] = true.into();
    assistant.data["message"]["content"][2]["text"] = "hidden".into();
    push(&mut events, assistant);
    for query in ["hidden", "parent"] {
        assert_eq!(
            call(&events, "fork", json!({"query":query})).unwrap()["results"],
            json!([])
        );
    }
    assert_eq!(
        call(&events, "fork", json!({"query":"visible"})).unwrap()["results"][0]["snippet"],
        "visible"
    );
}

#[test]
fn redaction_is_never_replaced_by_unfiltered_text_after_plugin_unload() {
    let mut events = vec![];
    push(&mut events, user("masked"));
    let mut plugin = Event::new("plugin:demo/redact", json!({}));
    plugin.ignorable = true;
    push(&mut events, plugin);
    let search = |events: &[Event]| call(events, "s", json!({"query":"masked"})).unwrap();
    assert_eq!(search(&events)["results"], json!([]));
    let proof = delivery::receipt(&events).unwrap();
    push(&mut events, proof);
    let reference = search(&events)["results"][0]["ref"].clone();
    assert!(reference.is_string());
    events[0].data["content"][0]["text"] = "secret".into();
    assert_eq!(
        call(&events, "s", json!({"ref":reference})),
        Err(Error::Unavailable)
    );
    assert_eq!(
        call(&events, "s", json!({"query":"secret"})).unwrap()["results"],
        json!([])
    );
}

#[test]
fn a_later_permission_change_cannot_restore_an_older_unmasked_version() {
    let mut events = vec![];
    push(&mut events, user("before"));
    for text in ["before", "masked", "before"] {
        let mut plugin = Event::new("plugin:demo/redact", json!({}));
        plugin.ignorable = true;
        push(&mut events, plugin);
        events[0].data["content"][0]["text"] = text.into();
        let proof = delivery::receipt(&events).unwrap();
        push(&mut events, proof);
    }
    assert_eq!(
        call(&events, "s", json!({"query":"before"})).unwrap()["results"],
        json!([])
    );
}

fn tool_events(name: &str) -> Vec<Event> {
    let mut events = vec![];
    push(
        &mut events,
        Event::new(
            "tool/call",
            json!({"turn":1,"step":1,"name":name,"callId":"a","arguments":"{}"}),
        ),
    );
    let result = json!({
        "turn":1, "step":1, "meta":{"text":"private"},
        "message":{
            "role":"tool", "isError":false, "source":{"kind":"tool","callId":"a"},
            "toolCallId":"a", "content":[{"type":"text","text":"original"}]
        }
    });
    push(
        &mut events,
        Event::surface("tool/result", result).citing(vec![0]),
    );
    events
}

#[tokio::test]
async fn read_requires_delivery_pairing_and_current_access_even_for_pruned_results() {
    let mut events = tool_events("read");
    let mut access = Access::default();
    access
        .filters
        .insert("read".into(), crate::registry::local_history().await);
    let query = |events: &[Event], projected: HashSet<u64>| {
        entries(events, &projected, &access)
            .map(|e| e.text)
            .collect::<Vec<_>>()
    };
    assert!(query(&events, HashSet::new()).is_empty());
    let proof = delivery::receipt(&events).unwrap();
    push(&mut events, proof);
    push(
        &mut events,
        Event::new("compaction/prune", json!({"shadowedSeqs":[1]})),
    );
    let mut replacement = events[1].clone().citing(vec![1]);
    replacement.surface_op = Some(SurfaceOp::Replace {
        start_seq: 1,
        end_seq: 1,
    });
    replacement.data["message"]["content"][0]["text"] = "placeholder".into();
    push(&mut events, replacement);
    assert_eq!(query(&events, HashSet::new()), ["original"]);
    assert!(query(&events, HashSet::from([4])).is_empty());
    assert!(
        entries(&events, &HashSet::new(), &Access::default())
            .next()
            .is_none()
    );
    for (index, key, value) in [
        (0, "callId", json!("b")),
        (
            0,
            "arguments",
            json!(r#"{"sandbox_permissions":"danger-full-access"}"#),
        ),
        (3, "shadowedSeqs", json!([2])),
    ] {
        let mut changed = events.clone();
        changed[index].data[key] = value;
        assert!(query(&changed, HashSet::new()).is_empty());
    }
    let mut changed = events.clone();
    changed[1].data["message"]["content"][0]["text"] = "modified".into();
    assert!(query(&changed, HashSet::new()).is_empty());
    push(
        &mut events,
        Event::new("permission/preset", json!({"preset":"read-only"})),
    );
    assert!(query(&events, HashSet::new()).is_empty());
}

#[tokio::test]
async fn search_does_not_feed_on_itself() {
    for name in [SEARCH, READ, crate::deferred::TOOL_SEARCH] {
        let mut access = Access::default();
        access
            .filters
            .insert(name.into(), crate::registry::local_history().await);
        let mut events = tool_events(name);
        let proof = delivery::receipt(&events).unwrap();
        push(&mut events, proof);
        assert!(entries(&events, &HashSet::new(), &access).next().is_none());
    }
}

#[test]
fn invalid_ranges_and_blank_queries_fail_without_panicking() {
    for args in [
        json!({"query":"  "}),
        json!({"ref":"x","offset":-1}),
        json!({"ref":"x","limit":0}),
        json!({"ref":"x","limit":MAX_LIMIT+1}),
    ] {
        assert_eq!(call(&[], "s", args), Err(Error::Invalid));
    }
    assert_eq!(
        call(&[], "s", json!({"ref":"/not/a/path"})),
        Err(Error::Unavailable)
    );
}
