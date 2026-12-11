CREATE TABLE product_review (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES catalog_product(id),
  author_member_id uuid NOT NULL REFERENCES member(id),
  order_line_id uuid NOT NULL UNIQUE REFERENCES commerce_order_line(id),
  operation_key text NOT NULL,
  body_sha256 text NOT NULL CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),
  body text CHECK (char_length(body) BETWEEN 1 AND 300),
  safety_result jsonb NOT NULL,
  state text NOT NULL DEFAULT 'published' CHECK (state IN ('published','hidden','deleted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (state <> 'published' OR body IS NOT NULL),
  UNIQUE(author_member_id,operation_key)
);
CREATE INDEX product_review_public_page ON product_review(product_id,created_at DESC,id DESC) WHERE state='published';
CREATE INDEX product_review_author ON product_review(author_member_id,product_id);
CREATE TABLE product_review_vote (
  review_id uuid NOT NULL REFERENCES product_review(id),
  member_id uuid NOT NULL REFERENCES member(id),
  vote text NOT NULL CHECK (vote IN ('up','down')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(review_id,member_id)
);
CREATE INDEX product_review_vote_member ON product_review_vote(member_id);
CREATE TABLE product_review_report (
  review_id uuid NOT NULL REFERENCES product_review(id),
  member_id uuid NOT NULL REFERENCES member(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(review_id,member_id)
);
CREATE INDEX product_review_report_member ON product_review_report(member_id);
