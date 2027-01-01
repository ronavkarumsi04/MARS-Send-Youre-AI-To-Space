//! Cross-language parity fixtures for the View tools schema.
//!
//! The same JSON cases in `packages/contracts/fixtures/view-plan-fixtures.json`
//! are checked by the TypeScript host contract (`validateViewPlan` in
//! `packages/contracts/src/view-plan.ts`) and by the Rust desktop validator
//! (`validate_plan` in `crate::viewplan`). Both sides must accept and reject the
//! same plans. The fixture covers every card kind, every limit at its boundary
//! (max accepted, max + 1 rejected), markup in titles and host-record checks.

#[cfg(test)]
mod tests {
    use crate::viewplan::{
        validate_plan, CardData, CardOrigin, ViewCard, ViewPlan, ViewPreset, MAX_CARDS,
        MAX_CHART_POINTS, MAX_LINKS, MAX_NOTE_CHARS, MAX_PLAN_ITEMS, MAX_TABLE_COLS,
        MAX_TABLE_ROWS, VIEW_PLAN_VERSION,
    };
    use serde_json::Value;

    const FIXTURES: &str =
        include_str!("../../../packages/contracts/fixtures/view-plan-fixtures.json");

    fn fixtures() -> Value {
        serde_json::from_str(FIXTURES).expect("fixture JSON parses")
    }

    #[test]
    fn typescript_and_rust_accept_and_reject_the_same_plans() {
        let doc = fixtures();
        let artifacts: Vec<String> = doc["artifactIds"]
            .as_array()
            .expect("artifactIds array")
            .iter()
            .map(|v| v.as_str().expect("artifact id is a string").to_string())
            .collect();
        let exists = |id: &str| artifacts.iter().any(|a| a == id);
        let cases = doc["cases"].as_array().expect("cases array");
        assert!(
            cases.len() >= 24,
            "fixture set should have at least 24 cases, got {}",
            cases.len()
        );
        let mut accepted = 0usize;
        let mut rejected = 0usize;
        for case in cases {
            let name = case["name"].as_str().expect("case name");
            let expected_ok = case["ok"].as_bool().expect("case ok flag");
            match serde_json::from_value::<ViewPlan>(case["plan"].clone()) {
                Ok(plan) => {
                    let res = validate_plan(&plan, &exists);
                    assert_eq!(
                        res.is_ok(),
                        expected_ok,
                        "case {name}: Rust validate_plan returned {res:?} but fixture expects ok={expected_ok}"
                    );
                    if let Err(err) = &res {
                        assert!(
                            !err.trim().is_empty(),
                            "case {name}: rejected plans need a fixed error message"
                        );
                        rejected += 1;
                    } else {
                        accepted += 1;
                    }
                }
                Err(err) => {
                    assert!(
                        !expected_ok,
                        "case {name}: fixture expects ok, but Rust could not deserialize the plan: {err}"
                    );
                    rejected += 1;
                }
            }
        }
        assert!(
            accepted >= 20 && rejected >= 30,
            "fixtures must cover accept and reject cases (accepted={accepted}, rejected={rejected})"
        );
    }

    #[test]
    fn rust_limits_match_the_shared_contract() {
        // Boundary values are exercised by the fixtures above; these guard the
        // constants so a drift in Rust is caught even before fixtures change.
        assert_eq!(VIEW_PLAN_VERSION, 1);
        assert_eq!(MAX_CARDS, 6);
        assert_eq!(MAX_TABLE_ROWS, 50);
        assert_eq!(MAX_TABLE_COLS, 6);
        assert_eq!(MAX_CHART_POINTS, 40);
        assert_eq!(MAX_NOTE_CHARS, 500);
        assert_eq!(MAX_LINKS, 12);
        assert_eq!(MAX_PLAN_ITEMS, 30);
    }

    #[test]
    fn a_minimal_plan_round_trips_through_the_fixture_json_shape() {
        // The TS contract produces `{ kind: "note", text }`; Rust serde must read
        // exactly that shape, and serialize back to it.
        let plan = ViewPlan {
            version: 1,
            preset: ViewPreset::Workbench,
            cards: vec![ViewCard {
                id: "c".into(),
                title: "Card".into(),
                origin: CardOrigin::Rover,
                data: CardData::Note { text: "ok".into() },
            }],
        };
        let json = serde_json::to_value(&plan).expect("serialize");
        assert_eq!(json["cards"][0]["data"]["kind"], "note");
        assert_eq!(json["cards"][0]["data"]["text"], "ok");
        let back: ViewPlan = serde_json::from_value(json).expect("deserialize");
        assert_eq!(plan, back);
        let exists = |id: &str| id == "unused";
        assert!(validate_plan(&back, &exists).is_ok());
    }
}
